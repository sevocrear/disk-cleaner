use crate::action::{Action, PhaseResult};
use crate::cmd::{run_command, which_bin};
use crate::config::Config;
use crate::docker_inventory::{
    builder_prune_command, image_remove_actions, list_build_cache, list_containers,
    list_images_for_containers, stale_images, summarize_build_cache,
};
use crate::docker_track::{store_path, UsageStore};
use crate::util::{docker_until_filter, parse_docker_system_df};

pub fn phase_docker(cfg: &Config) -> PhaseResult {
    let mut result = PhaseResult::new("docker");
    if which_bin("docker").is_none() {
        result.notes.push("docker not found; skipped".into());
        return result;
    }

    let until = docker_until_filter(cfg.docker_unused_days);

    let mut df = std::collections::HashMap::new();
    let cp = run_command(
        &[
            "docker".into(),
            "system".into(),
            "df".into(),
            "--format".into(),
            "{{.Type}}\t{{.Reclaimable}}".into(),
        ],
        cfg,
    );
    if cp.status == 0 {
        df = parse_docker_system_df(&cp.stdout);
        for line in cp.stdout.lines() {
            result.notes.push(format!("df: {}", line.trim()));
        }
    }

    let now = chrono::Utc::now().timestamp();
    let cutoff = now - (i64::from(cfg.docker_unused_days) * 24).max(1) * 3600;
    match list_containers(cfg) {
        Ok(containers) => {
            let eligible = containers.iter().filter(|c| {
                !c.running && c.created.is_some_and(|created| created < cutoff)
            }).count();
            if eligible > 0 {
                result.add(
                    Action::new(
                        "docker",
                        "docker_cmd",
                        "container_prune",
                        df.get("Containers").copied().unwrap_or(0),
                        format!("{eligible} stopped containers created before the cutoff (size is an upper bound)"),
                    )
                    .with_command(vec![
                        "docker".into(), "container".into(), "prune".into(), "-f".into(),
                        "--filter".into(), until,
                    ]),
                );
            } else {
                result.notes.push("no stopped containers older than threshold".into());
            }

            let store = UsageStore::load(&store_path());
            match list_images_for_containers(cfg, &store, now, &containers) {
                Ok(images) => {
                    let ids: Vec<_> = stale_images(&images, cfg.docker_unused_days, now)
                        .into_iter().map(|image| image.id.clone()).collect();
                    if ids.is_empty() {
                        result.notes.push("no unused images older than threshold".into());
                    }
                    match image_remove_actions(&images, &ids) {
                        Ok(actions) => actions.into_iter().for_each(|action| result.add(action)),
                        Err(e) => result.notes.push(format!("image planning failed: {e}")),
                    }
                }
                Err(e) => result.notes.push(format!("image listing failed: {e}")),
            }
        }
        Err(e) => result.notes.push(format!("container listing failed: {e}")),
    }

    if let Some(records) = list_build_cache(cfg, now) {
        let sum = summarize_build_cache(&records, cfg.docker_unused_days, now);
        if sum.stale_records > 0 {
            result.add(
                Action::new(
                    "docker",
                    "docker_cmd",
                    "builder_prune",
                    sum.stale_bytes,
                    format!(
                        "estimated build cache unused >{}d ({} records)",
                        cfg.docker_unused_days, sum.stale_records
                    ),
                )
                .with_command(builder_prune_command(cfg.docker_unused_days)),
            );
        } else {
            result.notes.push("no eligible build cache older than threshold".into());
        }
    } else {
        result.notes.push("build cache inventory unavailable (skipped buildx prune)".into());
    }

    let ncp = run_command(
        &[
            "docker".into(),
            "network".into(),
            "ls".into(),
            "-q".into(),
            "--filter".into(),
            "dangling=true".into(),
        ],
        cfg,
    );
    let dangling_networks = ncp.status == 0
        && ncp
            .stdout
            .split_whitespace()
            .any(|id| !id.is_empty());
    if dangling_networks {
        result.add(
            Action::new("docker", "docker_cmd", "network_prune", 0, "unused networks")
                .with_command(vec![
                    "docker".into(),
                    "network".into(),
                    "prune".into(),
                    "-f".into(),
                ]),
        );
    } else {
        result
            .notes
            .push("no dangling networks (skipped network_prune)".into());
    }

    if cfg.include_docker_volumes {
        // Docker 23+: `volume prune` without -a only removes anonymous volumes.
        // Named unused volumes (most of Local Volumes "reclaimable") need --all.
        let vcp = run_command(
            &["docker".into(), "system".into(), "df".into(), "-v".into()],
            cfg,
        );
        let (vol_bytes, vol_count) = if vcp.status == 0 {
            crate::util::unused_volume_bytes_from_df_v(&vcp.stdout)
        } else {
            (0, 0)
        };
        if vol_count > 0 && vol_bytes > 0 {
            result.add(
                Action::new(
                    "docker",
                    "docker_cmd",
                    "volume_prune",
                    vol_bytes,
                    format!("unused volumes · {vol_count} volumes (named+anonymous)"),
                )
                .with_command(vec![
                    "docker".into(),
                    "volume".into(),
                    "prune".into(),
                    "-af".into(),
                ]),
            );
        } else if vol_count > 0 {
            result.notes.push(format!(
                "{vol_count} unused volumes but size 0 (skipped volume_prune)"
            ));
        } else {
            result
                .notes
                .push("no unused volumes (skipped volume_prune)".into());
        }
    }

    result
}
