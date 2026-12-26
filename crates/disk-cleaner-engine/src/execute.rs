use crate::action::{Action, ApplyIssue, ApplyProgress, ApplyRecord, ApplySummary};
use crate::cmd::{run_command, CmdResult};
use crate::config::Config;
use crate::phases::dupes::keeper_still_identical;
use crate::safety::DeleteGuard;
use crate::trash::move_to_trash;
use crate::util::parse_reclaimed_bytes;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// Default worker count for filesystem deletes (bounded).
pub fn default_apply_jobs() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 8)
}

fn is_parallel_kind(kind: &str) -> bool {
    matches!(kind, "delete_file" | "delete_tree")
}

pub fn execute_actions(
    actions: &[Action],
    cfg: &Config,
    use_trash: bool,
) -> (Vec<ApplyRecord>, ApplySummary) {
    execute_actions_parallel(actions, cfg, use_trash, default_apply_jobs(), |_| {})
}

/// Apply actions with a bounded worker pool for filesystem deletes.
///
/// `delete_file` / `delete_tree` run concurrently (up to `jobs` workers).
/// Command actions and `rmdir_if_empty` stay sequential and drain in-flight
/// deletes first so empty-dir cleanup and prune commands stay correct.
pub fn execute_actions_parallel<F>(
    actions: &[Action],
    cfg: &Config,
    use_trash: bool,
    jobs: usize,
    on_progress: F,
) -> (Vec<ApplyRecord>, ApplySummary)
where
    F: Fn(ApplyProgress) + Sync,
{
    let total = actions.len() as u64;
    if total == 0 {
        on_progress(ApplyProgress {
            done: 0,
            total: 0,
            bytes_reclaimed: 0,
            failures: 0,
            path: String::new(),
        });
        return (Vec::new(), ApplySummary::default());
    }

    if !cfg.apply {
        return execute_dry_run(actions, &on_progress);
    }

    let jobs = jobs.max(1);
    let safety = ApplyGuard::new(actions, cfg);
    let records: Vec<Mutex<Option<ApplyRecord>>> =
        (0..actions.len()).map(|_| Mutex::new(None)).collect();
    let done = AtomicU64::new(0);
    let bytes_reclaimed = AtomicU64::new(0);
    let failures = AtomicU64::new(0);

    let notify = |path: &str| {
        on_progress(ApplyProgress {
            done: done.load(Ordering::Relaxed),
            total,
            bytes_reclaimed: bytes_reclaimed.load(Ordering::Relaxed),
            failures: failures.load(Ordering::Relaxed),
            path: path.to_string(),
        });
    };

    let mut i = 0;
    while i < actions.len() {
        if is_parallel_kind(&actions[i].kind) {
            let start = i;
            while i < actions.len() && is_parallel_kind(&actions[i].kind) {
                i += 1;
            }
            run_parallel_segment(
                &actions[start..i],
                start,
                cfg,
                &safety,
                use_trash,
                jobs,
                &records,
                &done,
                &bytes_reclaimed,
                &failures,
                &notify,
            );
        } else {
            let start = i;
            let action = &actions[i];
            i += 1;
            let mut batch = Vec::new();
            if let Some(prefix) = package_command_prefix(action) {
                while i < actions.len()
                    && actions[i].kind == action.kind
                    && package_command_prefix(&actions[i]) == Some(prefix)
                {
                    i += 1;
                }
                if i - start > 1 {
                    let mut command = prefix.to_vec();
                    command.extend(actions[start..i].iter().filter_map(|a| a.command.as_ref()?.last().cloned()));
                    let output = run_command(&command, cfg);
                    batch.extend(actions[start..i].iter().map(|a| command_record(a, &output)));
                }
            }
            if batch.is_empty() {
                batch.push(apply_one_record(action, cfg, &safety, use_trash));
            }
            for (record, slot) in batch.into_iter().zip(&records[start..i]) {
                account_record(&record, &done, &bytes_reclaimed, &failures);
                notify(&record.action.path);
                if let Ok(mut slot) = slot.lock() {
                    *slot = Some(record);
                }
            }
        }
    }

    let log: Vec<ApplyRecord> = records
        .into_iter()
        .enumerate()
        .map(|(idx, slot)| {
            slot.into_inner().ok().flatten().unwrap_or_else(|| ApplyRecord {
                action: actions[idx].clone(),
                applied: false,
                error: Some("missing apply record".into()),
                reclaimed_bytes: None,
                stdout: None,
                stderr: None,
            })
        })
        .collect();

    let summary = summarize(&log, use_trash);
    (log, summary)
}

fn execute_dry_run<F>(actions: &[Action], on_progress: &F) -> (Vec<ApplyRecord>, ApplySummary)
where
    F: Fn(ApplyProgress) + Sync,
{
    let total = actions.len() as u64;
    let mut log = Vec::with_capacity(actions.len());
    for (i, action) in actions.iter().enumerate() {
        log.push(ApplyRecord {
            action: action.clone(),
            applied: false,
            error: None,
            reclaimed_bytes: None,
            stdout: None,
            stderr: None,
        });
        on_progress(ApplyProgress {
            done: (i + 1) as u64,
            total,
            bytes_reclaimed: 0,
            failures: 0,
            path: action.path.clone(),
        });
    }
    (log, ApplySummary::default())
}

fn run_parallel_segment<N>(
    segment: &[Action],
    base_index: usize,
    cfg: &Config,
    safety: &ApplyGuard,
    use_trash: bool,
    jobs: usize,
    records: &[Mutex<Option<ApplyRecord>>],
    done: &AtomicU64,
    bytes_reclaimed: &AtomicU64,
    failures: &AtomicU64,
    notify: &N,
) where
    N: Fn(&str) + Sync,
{
    if segment.is_empty() {
        return;
    }
    let next = AtomicUsize::new(0);
    let worker_count = jobs.min(segment.len()).max(1);
    let cfg = Arc::new(cfg.clone());

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            let cfg = Arc::clone(&cfg);
            let next = &next;
            let records = records;
            let done = done;
            let bytes_reclaimed = bytes_reclaimed;
            let failures = failures;
            let notify = notify;
            scope.spawn(move || {
                loop {
                    let local = next.fetch_add(1, Ordering::Relaxed);
                    if local >= segment.len() {
                        break;
                    }
                    let action = &segment[local];
                    let rec = apply_one_record(action, cfg.as_ref(), safety, use_trash);
                    account_record(&rec, done, bytes_reclaimed, failures);
                    let path = action.path.clone();
                    if let Ok(mut slot) = records[base_index + local].lock() {
                        *slot = Some(rec);
                    }
                    notify(&path);
                }
            });
        }
    });
}

fn account_record(
    rec: &ApplyRecord,
    done: &AtomicU64,
    bytes_reclaimed: &AtomicU64,
    failures: &AtomicU64,
) {
    done.fetch_add(1, Ordering::Relaxed);
    if rec.applied {
        let bytes = rec.reclaimed_bytes.unwrap_or(rec.action.bytes);
        bytes_reclaimed.fetch_add(bytes, Ordering::Relaxed);
    } else if rec.error.is_some() {
        failures.fetch_add(1, Ordering::Relaxed);
    }
}

fn summarize(log: &[ApplyRecord], use_trash: bool) -> ApplySummary {
    let mut summary = ApplySummary::default();
    let mut by_phase: HashMap<String, u64> = HashMap::new();
    for rec in log {
        if rec.applied {
            summary.files_deleted += 1;
            if use_trash && is_parallel_kind(&rec.action.kind) {
                summary.bytes_trashed = summary.bytes_trashed.saturating_add(rec.action.bytes);
            }
            let bytes = rec.reclaimed_bytes.unwrap_or(rec.action.bytes);
            summary.bytes_reclaimed = summary.bytes_reclaimed.saturating_add(bytes);
            *by_phase.entry(rec.action.phase.clone()).or_default() += bytes;
        } else {
            let message = if let Some(error) = &rec.error {
                summary.failures += 1;
                error.clone()
            } else {
                summary.skipped += 1;
                "No eligible items were removed. Scan again to refresh the estimate.".into()
            };
            summary.issues.push(ApplyIssue {
                id: rec.action.id.clone(),
                phase: rec.action.phase.clone(),
                path: rec.action.path.clone(),
                message,
            });
        }
    }
    summary.by_phase = by_phase.into_iter().collect();
    summary.by_phase.sort_by(|a, b| b.1.cmp(&a.1));
    summary
}

/// Last line of defense, checked right before each filesystem delete:
/// `never_delete` patterns for every phase, system-file checks for automatic file scans,
/// and dupes only while their kept copy survives unchanged.
struct ApplyGuard {
    guard: Result<DeleteGuard, String>,
    /// Paths deleted in this run (a dupe's kept copy must not be among them).
    deleting: HashSet<String>,
}

impl ApplyGuard {
    fn new(actions: &[Action], cfg: &Config) -> Self {
        Self {
            guard: DeleteGuard::new(cfg),
            deleting: actions
                .iter()
                .filter(|a| is_parallel_kind(&a.kind))
                .map(|a| a.path.clone())
                .collect(),
        }
    }

    fn check(&self, action: &Action) -> Result<(), String> {
        if !matches!(action.kind.as_str(), "delete_file" | "delete_tree" | "rmdir_if_empty") {
            return Ok(());
        }
        let guard = self.guard.as_ref().map_err(|e| format!("refused: {e}"))?;
        let p = Path::new(&action.path);
        if action.kind == "delete_tree" {
            if let Some(hit) = guard.never_delete_inside(p) {
                return Err(format!("refused: contains never-delete path {}", hit.display()));
            }
        } else if guard.is_never_delete(p) {
            return Err("refused: matches a never-delete pattern".into());
        }
        if action.kind == "delete_file" && matches!(action.phase.as_str(), "files" | "dupes" | "media")
        {
            if let Some(reason) = guard.file_block_reason(p) {
                return Err(format!("refused: {reason}"));
            }
        }
        if action.phase == "dupes" && action.kind == "delete_file" {
            let keeper = action
                .keep
                .as_deref()
                .ok_or("refused: duplicate without a kept copy")?;
            if self.deleting.contains(keeper) {
                return Err(format!("refused: kept copy {keeper} is also being deleted"));
            }
            keeper_still_identical(p, Path::new(keeper)).map_err(|e| format!("refused: {e}"))?;
        }
        Ok(())
    }
}

fn apply_one_record(
    action: &Action,
    cfg: &Config,
    safety: &ApplyGuard,
    use_trash: bool,
) -> ApplyRecord {
    match safety.check(action).and_then(|()| apply_one(action, cfg, use_trash)) {
        Ok(rec) => rec,
        Err(e) => ApplyRecord {
            action: action.clone(),
            applied: false,
            error: Some(e),
            reclaimed_bytes: None,
            stdout: None,
            stderr: None,
        },
    }
}

/// A package transaction can share one authentication request for its targets.
fn package_command_prefix(action: &Action) -> Option<&[String]> {
    let (target, prefix) = action.command.as_ref()?.split_last()?;
    match action.kind.as_str() {
        "snap_remove" if target == &action.path
            && (prefix == ["snap", "remove"]
                || prefix == ["/usr/bin/pkexec", "--disable-internal-agent", "/usr/bin/snap", "remove"]) =>
        {
            Some(prefix)
        }
        "flatpak_uninstall" if target.starts_with("app/")
            && matches!(prefix, [bin, op, yes, scope]
                if bin == "flatpak" && op == "uninstall" && yes == "-y"
                    && (matches!(scope.as_str(), "--system" | "--user") || scope.starts_with("--installation="))) =>
        {
            Some(prefix)
        }
        _ => None,
    }
}

fn command_record(action: &Action, output: &CmdResult) -> ApplyRecord {
    let combined = format!("{}\n{}", output.stdout, output.stderr);
    let reported = parse_reclaimed_bytes(&combined);
    let mut record = ApplyRecord {
        action: action.clone(),
        applied: output.status == 0,
        error: None,
        // Per-package savings are unknown even after a successful transaction.
        reclaimed_bytes: Some(if matches!(action.kind.as_str(), "snap_remove" | "flatpak_uninstall") {
            0
        } else {
            reported.unwrap_or(0)
        }),
        stdout: Some(tail(&output.stdout)),
        stderr: Some(tail(&output.stderr)),
    };
    if output.status != 0 {
        let detail = if output.stderr.trim().is_empty() {
            output.stdout.trim()
        } else {
            output.stderr.trim()
        };
        record.error = Some(if detail.is_empty() {
            format!("exit {}", output.status)
        } else {
            format!("exit {}: {}", output.status, tail(detail))
        });
    } else if action.kind == "docker_cmd"
        && reported == Some(0)
        && matches!(action.path.as_str(), "builder_prune" | "container_prune" | "volume_prune")
    {
        // Prune exits successfully even when there is nothing to remove.
        record.applied = output.stdout.lines().any(|line| {
            let line = line.trim();
            line.starts_with("Deleted ")
                || line.split_whitespace().nth(1).is_some_and(|field| matches!(field, "true" | "false"))
        });
    }
    record
}

fn tail(output: &str) -> String {
    let start = output.char_indices().rev().nth(1999).map_or(0, |(i, _)| i);
    output[start..].to_string()
}

fn apply_one(action: &Action, cfg: &Config, use_trash: bool) -> Result<ApplyRecord, String> {
    let mut rec = ApplyRecord {
        action: action.clone(),
        applied: false,
        error: None,
        reclaimed_bytes: None,
        stdout: None,
        stderr: None,
    };
    match action.kind.as_str() {
        "delete_file" => {
            let p = PathBuf::from(&action.path);
            if p.is_file() || p.is_symlink() {
                if use_trash {
                    move_to_trash(&cfg.home, &p).map_err(|e| e.to_string())?;
                } else {
                    std::fs::remove_file(&p)
                        .or_else(|_| {
                            #[cfg(unix)]
                            {
                                use std::os::unix::fs::PermissionsExt;
                                let mut perms = std::fs::metadata(&p)?.permissions();
                                perms.set_mode(0o600);
                                std::fs::set_permissions(&p, perms)?;
                            }
                            std::fs::remove_file(&p)
                        })
                        .map_err(|e| e.to_string())?;
                }
                rec.applied = true;
                rec.reclaimed_bytes = Some(if use_trash { 0 } else { action.bytes });
            }
        }
        "delete_tree" => {
            let p = PathBuf::from(&action.path);
            if p.is_dir() {
                if use_trash {
                    move_to_trash(&cfg.home, &p).map_err(|e| e.to_string())?;
                } else {
                    std::fs::remove_dir_all(&p).map_err(|e| e.to_string())?;
                }
                rec.applied = true;
                rec.reclaimed_bytes = Some(if use_trash { 0 } else { action.bytes });
            }
        }
        "rmdir_if_empty" => {
            let p = PathBuf::from(&action.path);
            if p.is_dir()
                && std::fs::read_dir(&p)
                    .map(|mut i| i.next().is_none())
                    .unwrap_or(false)
            {
                std::fs::remove_dir(&p).map_err(|e| e.to_string())?;
                rec.applied = true;
            }
        }
        "docker_cmd" | "cache_cmd" | "snap_remove" | "flatpak_uninstall" => {
            let cmd = action.command.as_ref().ok_or("missing cleanup command")?;
            return Ok(command_record(action, &run_command(cmd, cfg)));
        }
        "report" => {
            rec.applied = true;
        }
        other => {
            rec.error = Some(format!("unknown kind {other}"));
        }
    }
    Ok(rec)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::Mutex;
    use tempfile::tempdir;

    fn apply_cfg(home: PathBuf) -> Config {
        let mut cfg = Config::default();
        cfg.apply = true;
        cfg.home = home;
        cfg.gui_use_trash = false;
        cfg
    }

    #[test]
    fn cleanup_distinguishes_trash_skipped_prune_and_command_error() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("old-cache");
        fs::write(&file, b"abc").unwrap();
        let actions = [
            Action::new("caches", "delete_file", file.to_string_lossy(), 3, ""),
            Action::new("docker", "docker_cmd", "builder_prune", 1024, "").with_command(vec![
                "sh".into(), "-c".into(), "printf 'Total:\t0B\n'".into(),
            ]),
            Action::new("apps", "snap_remove", "demo", 1024, "").with_command(vec![
                "sh".into(), "-c".into(), "echo 'Access denied' >&2; exit 1".into(),
            ]),
        ];
        let cfg = apply_cfg(dir.path().to_path_buf());
        let (log, summary) = execute_actions(&actions, &cfg, true);
        assert_eq!(summary.files_deleted, 1);
        assert_eq!(summary.bytes_trashed, 3);
        assert_eq!(summary.bytes_reclaimed, 0);
        assert_eq!(summary.skipped, 1);
        assert_eq!(summary.failures, 1);
        assert_eq!(summary.issues[1].message, "exit 1: Access denied");
        assert!(log[0].applied);
        let items = crate::trash::list_trash(&cfg.home);
        assert_eq!(items.len(), 1);
        assert!(move_to_trash(&cfg.home, Path::new(&items[0].trash_path)).is_err());
    }

    #[test]
    fn parallel_deletes_many_files() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let files_dir = dir.path().join("files");
        fs::create_dir_all(&files_dir).unwrap();

        let mut actions = Vec::new();
        for i in 0..64 {
            let p = files_dir.join(format!("f{i}.txt"));
            fs::write(&p, vec![b'x'; i]).unwrap();
            actions.push(Action::new(
                "files",
                "delete_file",
                p.to_string_lossy(),
                i as u64,
                "test",
            ));
        }

        let progress = Mutex::new(Vec::new());
        let (log, summary) = execute_actions_parallel(
            &actions,
            &apply_cfg(home),
            false,
            4,
            |p| progress.lock().unwrap().push(p.done),
        );

        assert_eq!(summary.files_deleted, 64);
        assert_eq!(summary.failures, 0);
        assert_eq!(log.len(), 64);
        assert!(log.iter().all(|r| r.applied));
        assert_eq!(fs::read_dir(&files_dir).unwrap().count(), 0);
        let last = *progress.lock().unwrap().last().unwrap();
        assert_eq!(last, 64);
    }

    #[test]
    fn rmdir_runs_after_parallel_deletes() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let nested = dir.path().join("a").join("b");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("x.txt");
        fs::write(&file, b"hi").unwrap();

        let actions = vec![
            Action::new(
                "files",
                "delete_file",
                file.to_string_lossy(),
                2,
                "file",
            ),
            Action::new(
                "files",
                "rmdir_if_empty",
                nested.to_string_lossy(),
                0,
                "empty",
            ),
            Action::new(
                "files",
                "rmdir_if_empty",
                dir.path().join("a").to_string_lossy(),
                0,
                "empty",
            ),
        ];

        let (log, summary) = execute_actions_parallel(&actions, &apply_cfg(home), false, 4, |_| {});
        assert_eq!(summary.files_deleted, 3);
        assert!(log[0].applied);
        assert!(log[1].applied);
        assert!(log[2].applied);
        assert!(!nested.exists());
        assert!(!dir.path().join("a").exists());
    }

    #[test]
    fn guard_refuses_unsafe_deletes() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let d = dir.path().join("d");
        fs::create_dir_all(&d).unwrap();
        let w = |name: &str, data: &[u8]| {
            let p = d.join(name);
            fs::write(&p, data).unwrap();
            p.to_string_lossy().into_owned()
        };
        let keep_me = w("keep_me.bin", b"k");
        let lib = w("libz.so.1", b"l");
        let copy1 = w("copy1.bin", b"same");
        let keeper1 = w("keeper1.bin", b"same");
        let copy2 = w("copy2.bin", b"same2");
        let keeper2 = w("keeper2.bin", b"same2");
        let orphan = w("orphan.bin", b"o");

        let mut cfg = apply_cfg(home);
        cfg.never_delete = vec!["keep_me.*".into()];
        let actions = vec![
            Action::new("files", "delete_file", &keep_me, 1, "t"),
            Action::new("files", "delete_file", &lib, 1, "t"),
            Action::new("dupes", "delete_file", &copy1, 4, "t").with_keep(&keeper1),
            // Kept copy of the second group is itself deleted in this run → refused.
            Action::new("dupes", "delete_file", &copy2, 5, "t").with_keep(&keeper2),
            Action::new("files", "delete_file", &keeper2, 5, "t"),
            // Dupe without a recorded keeper → refused.
            Action::new("dupes", "delete_file", &orphan, 1, "t"),
        ];
        let (log, _) = execute_actions_parallel(&actions, &cfg, false, 2, |_| {});
        let applied: Vec<bool> = log.iter().map(|r| r.applied).collect();
        assert_eq!(applied, vec![false, false, true, false, true, false]);
        assert!(Path::new(&keep_me).exists());
        assert!(Path::new(&lib).exists());
        assert!(!Path::new(&copy1).exists());
        assert!(Path::new(&keeper1).exists());
        assert!(Path::new(&copy2).exists());
        assert!(Path::new(&orphan).exists());

        // Invalid pattern: every filesystem delete is refused.
        cfg.never_delete = vec!["re:(".into()];
        let actions = vec![Action::new("caches", "delete_file", &copy2, 5, "t")];
        let (log, _) = execute_actions_parallel(&actions, &cfg, false, 1, |_| {});
        assert!(!log[0].applied && log[0].error.is_some());
        assert!(Path::new(&copy2).exists());
    }
}
