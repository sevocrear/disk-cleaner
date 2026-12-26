import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  apiApplySelected,
  apiDeleteTrash,
  apiEmptyTrash,
  apiGetConfig,
  apiListDisks,
  apiListTrash,
  apiOpenPath,
  apiRestoreTrash,
  apiSaveConfig,
  apiStartScan,
  formatBytesLocal,
  parseSizeLocal,
} from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { DockerPanel } from "./DockerPanel";
import { OverviewPanel } from "./OverviewPanel";
import { SelectionBar } from "./SelectionBar";
import {
  actionable,
  canClean,
  cleanButtonLabel,
  defaultItemSelection,
  emptyItemSelection,
  isCommandAction,
  isItemSelected,
  isSelectionEmpty,
  pruneItemSelection,
  resolveSelectedActions,
  selectionAfterEnablingCategory,
  selectionWithAll,
  selectionWithSized,
  toggleItemSelection,
  type ItemSelection,
} from "./selection";
import type { Action, ApplyProgress, ApplySummary, Config, DiskInfo, Panel, PhaseResult, TrashItem } from "./types";

const NAV: { id: Panel; label: string }[] = [
  { id: "scan", label: "Deep clean" },
  { id: "review", label: "Review" },
  { id: "overview", label: "Overview" },
  { id: "docker", label: "Docker" },
  { id: "disks", label: "Disks" },
  { id: "trash", label: "Trash" },
  { id: "settings", label: "Settings" },
];

const PHASE_META: Record<string, { title: string; blurb: string; risk: "low" | "med" }> = {
  docker: { title: "Docker", blurb: "Stopped containers, unused images, build cache", risk: "med" },
  caches: { title: "Caches", blurb: "Old user cache entries", risk: "low" },
  files: {
    title: "Old files",
    blurb: "Large unused files in caches, temp, and selected disks",
    risk: "low",
  },
  apps: { title: "Unused apps", blurb: "Snap, Flatpak, and AppImage candidates", risk: "med" },
  dupes: {
    title: "Duplicates",
    blurb: "Identical content under Downloads, temp, and selected disks",
    risk: "low",
  },
  media: {
    title: "Media libraries",
    blurb: "Large unused files only in Pictures, Videos, Music, Downloads",
    risk: "low",
  },
};

const REVIEW_ROW_HEIGHT = 72;
const REVIEW_OVERSCAN = 10;

type FlushSettings = () => Promise<boolean>;

type PhaseStatus = "idle" | "pending" | "running" | "done";

type PhaseSummary = {
  reclaimable_bytes: number;
  action_count: number;
};

function formatActionSize(a: Action): string {
  if (a.path === "network_prune" && a.bytes === 0) return "0B";
  return formatBytesLocal(a.bytes);
}

function formatPhaseSize(
  r: PhaseResult | undefined,
  summary: PhaseSummary | undefined,
  status: PhaseStatus,
): string {
  if (status === "pending" || status === "running") return "…";
  if (status === "idle") return "—";
  if (r) {
    const actions = actionable(r.actions);
    if (!actions.length) return "—";
    const known = actions.reduce((s, a) => s + a.bytes, 0);
    if (known > 0) return formatBytesLocal(known);
    return "0B";
  }
  if (summary) {
    if (summary.action_count === 0) return "—";
    if (summary.reclaimable_bytes > 0) return formatBytesLocal(summary.reclaimable_bytes);
    return "0B";
  }
  return "—";
}

function formatSelectionSize(actions: Action[]): string {
  if (!actions.length) return formatBytesLocal(0);
  const known = actions.reduce((s, a) => s + a.bytes, 0);
  return formatBytesLocal(known);
}

function isOpenablePath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("~");
}

function emptyPhaseStatuses(): Record<string, PhaseStatus> {
  return Object.fromEntries(Object.keys(PHASE_META).map((k) => [k, "idle" as PhaseStatus]));
}

function phaseSkipped(config: Config, name: string): boolean {
  const key = `skip_${name}` as keyof Config;
  return Boolean(config[key]);
}

function setPhasesSkipped(config: Config, skip: boolean): Config {
  return {
    ...config,
    skip_docker: skip,
    skip_caches: skip,
    skip_files: skip,
    skip_apps: skip,
    skip_dupes: skip,
    skip_media: skip,
  };
}

const SETTING_TIPS: Record<string, string> = {
  "Docker unused days":
    "Remove Docker images and stopped containers unused longer than this many days.",
  "File unused days":
    "Only consider files (and media libraries) whose last access and modification are both older than this.",
  "App unused days":
    "Flag Snap, Flatpak, and AppImage apps with no activity under this many days.",
  "Min file size":
    "Ignore files smaller than this when scanning old files and media. Accepts 1mb, 0.5kb, 5G; stored as bytes. Default 1 MiB.",
  "Min dupe size":
    "Only hash files at least this large when hunting duplicates. Accepts 1mb, 0.5kb, 5G. Larger = faster scans.",
  "Dedupe keep":
    "Which copy to keep in each duplicate group: newest, oldest, or first by path.",
  "Journal vacuum":
    "How far back to keep system journal logs when running as root (e.g. 7d, 2weeks).",
  "Confirm above":
    "CLI asks for confirmation when reclaimable space exceeds this. Accepts 1mb, 0.5kb, 5G. Default ~5 GiB.",
  "Move cleaned files to Trash (safer)":
    "Moves cleaned files to Trash, where you can restore them. Docker and package managers handle their own removals.",
  "Include Docker volumes":
    "Also remove unused Docker volumes (named and anonymous). Off by default — volumes can hold app data.",
  "Never delete":
    "One pattern per line. Matching files and folders are never deleted by any cleanup (duplicates, old files, media, caches, Overview). Glob: * within a folder, ** any depth, ? one char, ~/ = home. Without / it matches any file or folder name (*.py, secrets); with / it matches the end of a path (path/*.py, data/**/*.csv); starting with / or ~/ it is absolute (~/projects). Prefix re: for a regex on the full path (re:\\.co[a-z]*$). A folder match protects everything inside it.",
  "Allow HuggingFace / torch cache cleanup":
    "Allow reclaiming HuggingFace / torch / transformers caches that are normally protected.",
};

export default function App() {
  const [panel, setPanel] = useState<Panel>("scan");
  const [config, setConfig] = useState<Config | null>(null);
  const [results, setResults] = useState<PhaseResult[]>([]);
  const [phaseSummaries, setPhaseSummaries] = useState<Record<string, PhaseSummary>>({});
  const [phaseStatus, setPhaseStatus] = useState<Record<string, PhaseStatus>>(emptyPhaseStatuses);
  const [selection, setSelection] = useState<ItemSelection>(() => emptyItemSelection());
  const [scanning, setScanning] = useState(false);
  const [scanPhase, setScanPhase] = useState("");
  const [scanDoneCount, setScanDoneCount] = useState(0);
  const [scanTotalCount, setScanTotalCount] = useState(0);
  const [disks, setDisks] = useState<DiskInfo[]>([]);
  const [trash, setTrash] = useState<TrashItem[]>([]);
  const [confirmClean, setConfirmClean] = useState(false);
  const [report, setReport] = useState<ApplySummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [applyProgress, setApplyProgress] = useState<ApplyProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const applyProgressRef = useRef<ApplyProgress | null>(null);
  const applyRafRef = useRef<number | null>(null);
  const settingsFlush = useRef<FlushSettings | null>(null);

  useEffect(() => {
    apiGetConfig().then(setConfig).catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    const window = getCurrentWindow();
    let closing = false;
    const unlisten = window.onCloseRequested(async (event) => {
      const flush = settingsFlush.current;
      if (!flush) return;
      if (closing) {
        event.preventDefault();
        return;
      }
      closing = true;
      try {
        if (!await flush()) event.preventDefault();
      } catch (e) {
        event.preventDefault();
        setError(String(e));
      } finally {
        closing = false;
      }
    });
    unlisten.catch((e) => setError(String(e)));
    return () => { void unlisten.then((dispose) => dispose()).catch(() => undefined); };
  }, []);

  useEffect(() => {
    const unsubs: Array<() => void> = [];
    listen<{ phase: string }>("scan-phase-start", (e) => {
      const phase = e.payload.phase;
      setScanPhase(phase);
      setPhaseStatus((prev) => ({ ...prev, [phase]: "running" }));
    })
      .then((fn) => unsubs.push(fn))
      .catch(() => undefined);

    listen<{
      name: string;
      reclaimable_bytes: number;
      action_count: number;
      notes: string[];
    }>("scan-phase-done", (e) => {
      const { name, reclaimable_bytes, action_count } = e.payload;
      setPhaseSummaries((prev) => ({
        ...prev,
        [name]: { reclaimable_bytes, action_count },
      }));
      setPhaseStatus((prev) => ({ ...prev, [name]: "done" }));
      setScanDoneCount((n) => n + 1);
    })
      .then((fn) => unsubs.push(fn))
      .catch(() => undefined);

    listen<{ phase: string }>("scan-progress", (e) => {
      setScanPhase(e.payload.phase);
    })
      .then((fn) => unsubs.push(fn))
      .catch(() => undefined);

    // Coalesce apply-progress to one React update per animation frame.
    listen<ApplyProgress>("apply-progress", (e) => {
      applyProgressRef.current = e.payload;
      if (applyRafRef.current != null) return;
      applyRafRef.current = requestAnimationFrame(() => {
        applyRafRef.current = null;
        const latest = applyProgressRef.current;
        if (latest) startTransition(() => setApplyProgress(latest));
      });
    })
      .then((fn) => unsubs.push(fn))
      .catch(() => undefined);

    return () => {
      unsubs.forEach((u) => u());
      if (applyRafRef.current != null) cancelAnimationFrame(applyRafRef.current);
    };
  }, []);

  const refreshDisks = useCallback(() => {
    apiListDisks().then(setDisks).catch((e) => setError(String(e)));
  }, []);

  const refreshTrash = useCallback(() => {
    apiListTrash().then(setTrash).catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    if (panel === "disks") refreshDisks();
    if (panel === "trash") refreshTrash();
  }, [panel, refreshDisks, refreshTrash]);

  const enabledPhases = useMemo(() => {
    if (!config) return new Set<string>();
    return new Set(Object.keys(PHASE_META).filter((name) => !phaseSkipped(config, name)));
  }, [config]);

  const visibleResults = useMemo(
    () => results.filter((r) => enabledPhases.has(r.name)),
    [results, enabledPhases],
  );

  const allActions = useMemo(
    () => visibleResults.flatMap((r) => actionable(r.actions)),
    [visibleResults],
  );

  const selectedActions = useMemo(
    () => resolveSelectedActions(allActions, selection),
    [allActions, selection],
  );

  const selectedSizeLabel = formatSelectionSize(selectedActions);

  const enabledPhaseCount = useMemo(() => enabledPhases.size, [enabledPhases]);

  // Drop selection for unchecked categories so footer/Review match the checkboxes.
  useEffect(() => {
    if (!config) return;
    const allowed = new Set(allActions.map((a) => a.id));
    setSelection((prev) => pruneItemSelection(prev, allowed));
  }, [config, allActions]);

  async function runScan() {
    if (!config || busy || scanning) return;
    setScanning(true);
    setError(null);
    setScanPhase("starting");
    setResults([]);
    setPhaseSummaries({});
    setSelection(emptyItemSelection());
    setScanDoneCount(0);
    setScanTotalCount(enabledPhaseCount);
    const pending: Record<string, PhaseStatus> = emptyPhaseStatuses();
    for (const name of Object.keys(PHASE_META)) {
      pending[name] = phaseSkipped(config, name) ? "idle" : "pending";
    }
    setPhaseStatus(pending);
    try {
      const done = await apiStartScan(config);
      const enabled = done.results.filter((r) => !phaseSkipped(config, r.name));
      // Selection must land before/with results so Move to Trash is ready without Select all.
      setResults(done.results);
      setSelection(defaultItemSelection(enabled.flatMap((r) => r.actions)));
      startTransition(() => {
        setPhaseStatus((prev) => {
          const next = { ...prev };
          for (const name of Object.keys(PHASE_META)) {
            if (phaseSkipped(config, name)) next[name] = "idle";
            else next[name] = "done";
          }
          return next;
        });
        setPhaseSummaries((prev) => {
          const next = { ...prev };
          for (const r of done.results) {
            next[r.name] = {
              reclaimable_bytes: r.reclaimable_bytes,
              action_count: actionable(r.actions).length,
            };
          }
          return next;
        });
      });
    } catch (e) {
      setError(String(e));
    } finally {
      setScanning(false);
      setScanPhase("");
    }
  }

  async function cleanSelected() {
    if (!config || !canClean(selectedActions.length, busy, scanning)) return;
    setConfirmClean(false);
    setBusy(true);
    setError(null);
    setApplyProgress({
      done: 0,
      total: selectedActions.length,
      bytes_reclaimed: 0,
      failures: 0,
      path: "",
    });
    try {
      const { summary, completed_ids } = await apiApplySelected(config, selectedActions);
      const completed = new Set(completed_ids);
      setResults((prev) => prev.map((phase) => {
        const actions = phase.actions.filter((action) => !completed.has(action.id));
        return { ...phase, actions, reclaimable_bytes: actions.reduce((sum, action) => sum + action.bytes, 0) };
      }));
      setSelection({
        ...emptyItemSelection(),
        ids: new Set(summary.issues.map((issue) => issue.id)),
      });
      setReport(summary);
      refreshDisks();
      refreshTrash();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setApplyProgress(null);
      applyProgressRef.current = null;
    }
  }

  function togglePhase(name: string, skip: boolean) {
    if (!config) return;
    const key = `skip_${name}` as keyof Config;
    setConfig({ ...config, [key]: skip });
    // Checking a category must enable Move to Trash for its scan results.
    if (!skip) {
      setSelection((prev) => selectionAfterEnablingCategory(prev));
    }
  }

  /** Select all categories + all scan items (includeAll — works for huge result sets). */
  function selectAllDeepClean() {
    if (!config) return;
    setConfig(setPhasesSkipped(config, false));
    setSelection(selectionWithAll());
  }

  /** Always clear category checkboxes and item selection. */
  function deselectAllDeepClean() {
    if (!config) return;
    setConfig(setPhasesSkipped(config, true));
    setSelection(emptyItemSelection());
  }

  function selectAllReview() {
    setSelection(selectionWithAll());
  }

  function deselectAllReview() {
    setSelection(emptyItemSelection());
  }

  function selectSizedReview() {
    setSelection(selectionWithSized(allActions));
  }

  const saveSettings = useCallback(async (next: Config) => {
    await apiSaveConfig(next);
    setConfig(next);
  }, []);

  async function navigate(next: Panel) {
    if (next === panel) return;
    if (panel === "settings" && settingsFlush.current && !(await settingsFlush.current())) return;
    setPanel(next);
  }

  if (!config) {
    return <div className="empty">Loading…</div>;
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-logo" src="/logo.png" alt="" width={44} height={44} />
          <div>
            <h1>Disk Cleaner</h1>
            <p>Soft space, clear mind</p>
          </div>
        </div>
        {NAV.map((n) => (
          <button
            key={n.id}
            className={`nav-btn ${panel === n.id ? "active" : ""}`}
            disabled={busy}
            onClick={() => void navigate(n.id)}
          >
            {n.label}
          </button>
        ))}
        {scanning && (
          <div className="scan-banner" aria-live="polite">
            Scanning {scanDoneCount}/{scanTotalCount || "…"}
            {scanPhase ? ` · ${scanPhase}` : ""}
          </div>
        )}
      </aside>

      <main className="main">
        {error && (
          <div style={{ padding: "12px 28px 0", color: "#7a4545" }}>{error}</div>
        )}

        {panel === "scan" && (
          <ScanPanel
            results={results}
            phaseSummaries={phaseSummaries}
            phaseStatus={phaseStatus}
            config={config}
            scanning={scanning}
            busy={busy}
            scanPhase={scanPhase}
            selectedCount={selectedActions.length}
            onScan={runScan}
            onTogglePhase={togglePhase}
            onSelectAll={selectAllDeepClean}
            onDeselectAll={deselectAllDeepClean}
          />
        )}

        {panel === "review" && (
          <ReviewPanel
            actions={allActions}
            selection={selection}
            selectedCount={selectedActions.length}
            onSelectAll={selectAllReview}
            onDeselectAll={deselectAllReview}
            onSelectSized={selectSizedReview}
            onToggleItem={(id, checked) => setSelection((prev) => toggleItemSelection(prev, id, checked))}
          />
        )}

        {panel === "overview" && (
          <OverviewPanel
            config={config}
            onChanged={() => {
              refreshDisks();
              refreshTrash();
            }}
          />
        )}

        {panel === "docker" && <DockerPanel config={config} />}

        {panel === "disks" && (
          <DisksPanel
            disks={disks}
            scanMounts={config.scan_mounts ?? ["/"]}
            onRefresh={refreshDisks}
            onToggleMount={(mount, on) => {
              const cur = [...(config.scan_mounts ?? ["/"])];
              const next = on
                ? cur.includes(mount)
                  ? cur
                  : [...cur, mount]
                : cur.filter((m) => m !== mount);
              const nextCfg = { ...config, scan_mounts: next };
              setConfig(nextCfg);
              apiSaveConfig(nextCfg).catch((e) => setError(String(e)));
            }}
          />
        )}

        {panel === "trash" && (
          <TrashPanel
            items={trash}
            onRestore={async (item) => {
              try {
                await apiRestoreTrash(item);
                refreshTrash();
              } catch (e) {
                setError(String(e));
              }
            }}
            onDelete={async (item) => {
              try {
                await apiDeleteTrash(item);
                refreshTrash();
              } catch (e) {
                setError(String(e));
              }
            }}
            onEmpty={async () => {
              try {
                await apiEmptyTrash();
                refreshTrash();
              } catch (e) {
                setError(String(e));
              }
            }}
          />
        )}

        {panel === "settings" && (
          <SettingsPanel config={config} onSave={saveSettings} flushRef={settingsFlush} />
        )}

        {(panel === "scan" || panel === "review") && (
          <div className="footer-bar">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="meta">
                {scanning
                  ? `Scanning ${scanDoneCount}/${scanTotalCount || "…"}`
                  : busy && applyProgress
                    ? `Cleaning ${applyProgress.done.toLocaleString()}/${applyProgress.total.toLocaleString()}${
                        applyProgress.failures ? ` · ${applyProgress.failures} failed` : ""
                      }`
                    : `${selectedActions.length} selected`}
              </div>
              <div className="display-num" style={{ fontSize: "1.6rem" }}>
                {scanning
                  ? "…"
                  : busy && applyProgress
                    ? formatBytesLocal(applyProgress.bytes_reclaimed)
                    : selectedSizeLabel}
              </div>
              {busy && applyProgress && applyProgress.total > 0 && (
                <div className="progress progress-determinate" style={{ marginTop: 8, maxWidth: 280 }}>
                  <span
                    style={{
                      width: `${Math.min(100, (100 * applyProgress.done) / applyProgress.total)}%`,
                    }}
                  />
                </div>
              )}
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              {panel === "scan" && (
                <button
                  className="btn btn-ghost"
                  onClick={() => setPanel("review")}
                  disabled={!allActions.length && !scanning}
                >
                  Review
                </button>
              )}
              <button
                className="btn btn-primary"
                disabled={!canClean(selectedActions.length, busy, scanning)}
                onClick={() => {
                  if (!config.gui_use_trash || selectedActions.some(isCommandAction)) setConfirmClean(true);
                  else void cleanSelected();
                }}
              >
                {scanning
                  ? "Scanning…"
                  : cleanButtonLabel(selectedActions, config.gui_use_trash, busy)}
              </button>
            </div>
          </div>
        )}
      </main>

      {confirmClean && (
        <ConfirmDialog
          title="Clean selected items?"
          confirmLabel="Clean"
          danger
          onConfirm={() => void cleanSelected()}
          onCancel={() => setConfirmClean(false)}
        >
          <p>Clean {selectedActions.length} selected items.</p>
          {config.gui_use_trash && selectedActions.some((a) => !isCommandAction(a)) && (
            <p>Selected files will move to Trash.</p>
          )}
          {selectedActions.some((a) => a.kind === "docker_cmd") && (
            <p>Docker will permanently remove eligible resources.</p>
          )}
          {selectedActions.some((a) => a.phase === "apps") && (
            <ul className="cleanup-issues">
              {selectedActions.filter((a) => a.phase === "apps").map((a) => (
                <li key={a.id}>
                  {a.kind === "snap_remove" ? "Uninstall Snap" : a.kind === "flatpak_uninstall" ? "Uninstall Flatpak" : config.gui_use_trash ? "Move to Trash" : "Delete"} · {a.path}
                </li>
              ))}
            </ul>
          )}
          {selectedActions.some((a) => a.kind === "snap_remove") && (
            <p>Snap will ask for administrator authentication once for the selected apps.</p>
          )}
          {selectedActions.some((a) => a.kind === "flatpak_uninstall") && (
            <p>Flatpak may request authorization for system installations.</p>
          )}
          {!config.gui_use_trash && selectedActions.some((a) => !isCommandAction(a)) && (
            <p>Selected files will be permanently deleted.</p>
          )}
        </ConfirmDialog>
      )}

      {report && (
        <div className="overlay" onClick={() => setReport(null)}>
          <div className="report-sheet cleanup-report" role="dialog" aria-modal="true" aria-label="Cleanup results" onClick={(e) => e.stopPropagation()}>
            <h3>Cleanup results</h3>
            <p style={{ color: "var(--muted)", margin: 0 }}>
              {report.files_deleted} {report.files_deleted === 1 ? "item" : "items"} cleaned
              {report.failures ? ` · ${report.failures} failed` : ""}
              {report.skipped ? ` · ${report.skipped} skipped` : ""}
            </p>
            <div className="big">{formatBytesLocal(report.bytes_reclaimed)}</div>
            <p className="meta">Reported reclaimed space</p>
            {report.bytes_trashed > 0 && <p>{formatBytesLocal(report.bytes_trashed)} moved to Trash</p>}
            <div style={{ textAlign: "left", margin: "18px 0 24px" }}>
              {report.by_phase.filter(([, bytes]) => bytes > 0).map(([phase, bytes]) => (
                <div
                  key={phase}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    padding: "6px 0",
                    borderBottom: "1px solid var(--line)",
                  }}
                >
                  <span>{PHASE_META[phase]?.title || phase}</span>
                  <span>{formatBytesLocal(bytes)}</span>
                </div>
              ))}
            </div>
            {report.issues.length > 0 && (
              <ul className="cleanup-issues">
                {report.issues.map((issue) => (
                  <li key={issue.id}>
                    <strong>{PHASE_META[issue.phase]?.title ?? issue.phase} · {issue.path}</strong>
                    <div className="meta">{issue.message}</div>
                  </li>
                ))}
              </ul>
            )}
            <button className="btn btn-primary" onClick={() => setReport(null)}>
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ScanPanel({
  results,
  phaseSummaries,
  phaseStatus,
  config,
  scanning,
  busy,
  scanPhase,
  selectedCount,
  onScan,
  onTogglePhase,
  onSelectAll,
  onDeselectAll,
}: {
  results: PhaseResult[];
  phaseSummaries: Record<string, PhaseSummary>;
  phaseStatus: Record<string, PhaseStatus>;
  config: Config;
  scanning: boolean;
  busy: boolean;
  scanPhase: string;
  selectedCount: number;
  onScan: () => void;
  onTogglePhase: (name: string, skip: boolean) => void;
  onSelectAll: () => void;
  onDeselectAll: () => void;
}) {
  const byName = Object.fromEntries(results.map((r) => [r.name, r]));
  const phases = Object.keys(PHASE_META);
  const anyDone = phases.some((n) => phaseStatus[n] === "done");
  const enabled = phases.filter((n) => !phaseSkipped(config, n));
  const knownTotal = enabled.reduce((s, name) => {
    const r = byName[name];
    if (r) {
      return s + actionable(r.actions).reduce((x, a) => x + a.bytes, 0);
    }
    return s + (phaseSummaries[name]?.reclaimable_bytes || 0);
  }, 0);
  const totalLabel = scanning
    ? "…"
    : anyDone || results.length
      ? knownTotal > 0
        ? formatBytesLocal(knownTotal)
        : enabled.some((name) => {
            const r = byName[name];
            if (r) return actionable(r.actions).length > 0;
            return (phaseSummaries[name]?.action_count || 0) > 0;
          })
          ? "0B"
          : "—"
      : "—";

  return (
    <div className="panel">
      <div className="panel-header" style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
        <div>
          <h2>Deep cleanup</h2>
          <p>Choose categories, scan safely, then select items before anything is removed.</p>
        </div>
        <div style={{ textAlign: "right" }}>
          <div className="meta">Estimated cleanup</div>
          <div className="display-num">{totalLabel}</div>
        </div>
      </div>

      {scanning && (
        <div>
          <div className="progress">
            <span />
          </div>
          <p style={{ color: "var(--muted)", fontSize: "0.9rem" }}>
            Scanning {scanPhase || "…"} (categories run in parallel)
          </p>
        </div>
      )}

      <SelectionBar disabled={scanning || busy} onSelectAll={onSelectAll} onDeselectAll={onDeselectAll} />

      <div className="row-list">
        {phases.map((name) => {
          const meta = PHASE_META[name];
          const skipped = phaseSkipped(config, name);
          const r = byName[name];
          const status = skipped ? "idle" : phaseStatus[name] || "idle";
          return (
            <div className="cat-row" key={name}>
              <input
                type="checkbox"
                checked={!skipped}
                disabled={scanning || busy}
                onChange={(e) => onTogglePhase(name, !e.target.checked)}
              />
              <div>
                <strong title={r?.notes.join("\n")}>{meta.title}</strong>
                <div className="meta">{meta.blurb}</div>
              </div>
              <span className={`chip ${meta.risk}`}>{meta.risk === "low" ? "Low risk" : "Review"}</span>
              <strong>{skipped ? "—" : formatPhaseSize(r, phaseSummaries[name], status)}</strong>
            </div>
          );
        })}
      </div>

      {(results.length > 0 || anyDone) && !scanning && selectedCount === 0 && (
        <p style={{ color: "var(--muted)", fontSize: "0.9rem", margin: "0 0 12px" }}>
          {enabled.length === 0
            ? "All categories cleared. Use Select all or check a category to clean."
            : "No items selected. Check a category or use Select all."}
        </p>
      )}

      <div>
        <button className="btn btn-primary" onClick={onScan} disabled={scanning || busy}>
          {scanning ? "Scanning…" : results.length || anyDone ? "Scan again" : "Scan"}
        </button>
      </div>
    </div>
  );
}

function ReviewPanel({
  actions,
  selection,
  selectedCount,
  onSelectAll,
  onDeselectAll,
  onSelectSized,
  onToggleItem,
}: {
  actions: Action[];
  selection: ItemSelection;
  selectedCount: number;
  onSelectAll: () => void;
  onDeselectAll: () => void;
  onSelectSized: () => void;
  onToggleItem: (id: string, checked: boolean) => void;
}) {
  if (!actions.length) {
    return (
      <div className="panel">
        <div className="panel-header">
          <h2>Review</h2>
          <p>Only checked categories from Deep clean appear here.</p>
        </div>
        <div className="empty">Nothing to review yet — enable a category and scan.</div>
      </div>
    );
  }

  return (
    <div className="panel review-panel">
      <div className="panel-header">
        <h2>Review</h2>
        <p>
          Showing {actions.length.toLocaleString()} items from checked categories only.
          {selectedCount === 0 ? " Nothing selected — use Select sized / Select all." : ""}
        </p>
      </div>
      <SelectionBar
        showSized
        disableSelectAll={actions.length === 0}
        disableDeselectAll={selectedCount === 0}
        onSelectSized={onSelectSized}
        onSelectAll={onSelectAll}
        onDeselectAll={onDeselectAll}
      />
      <VirtualActionList actions={actions} selection={selection} onToggleItem={onToggleItem} />
    </div>
  );
}

function VirtualActionList({
  actions,
  selection,
  onToggleItem,
}: {
  actions: Action[];
  selection: ItemSelection;
  onToggleItem: (id: string, checked: boolean) => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(480);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const sync = () => setViewportH(el.clientHeight || 480);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const totalH = actions.length * REVIEW_ROW_HEIGHT;
  const start = Math.max(0, Math.floor(scrollTop / REVIEW_ROW_HEIGHT) - REVIEW_OVERSCAN);
  const visibleCount = Math.ceil(viewportH / REVIEW_ROW_HEIGHT) + REVIEW_OVERSCAN * 2;
  const end = Math.min(actions.length, start + visibleCount);
  const slice = actions.slice(start, end);

  return (
    <div
      className="virtual-list"
      ref={scrollerRef}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div className="virtual-list-spacer" style={{ height: totalH }}>
        <div
          className="virtual-list-window"
          style={{ transform: `translateY(${start * REVIEW_ROW_HEIGHT}px)` }}
        >
          {slice.map((a) => (
            <div className="file-row" key={a.id} style={{ height: REVIEW_ROW_HEIGHT }}>
              <input
                type="checkbox"
                checked={isItemSelected(a.id, selection)}
                onChange={(e) => onToggleItem(a.id, e.target.checked)}
              />
              <div className="file-row-text">
                <div className="path" title={a.path}>
                  {a.path}
                </div>
                <div className="meta">
                  {a.phase} · {a.detail}
                  {isCommandAction(a) ? " · command" : ""}
                </div>
              </div>
              {isOpenablePath(a.path) ? (
                <button className="btn btn-ghost" onClick={() => apiOpenPath(a.path)}>
                  Open
                </button>
              ) : (
                <span className="meta" style={{ minWidth: 52, textAlign: "center" }}>
                  —
                </span>
              )}
              <strong>{formatActionSize(a)}</strong>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function DisksPanel({
  disks,
  scanMounts,
  onRefresh,
  onToggleMount,
}: {
  disks: DiskInfo[];
  scanMounts: string[];
  onRefresh: () => void;
  onToggleMount: (mount: string, on: boolean) => void;
}) {
  const selected = new Set(scanMounts);
  return (
    <div className="panel">
      <div className="panel-header" style={{ display: "flex", justifyContent: "space-between" }}>
        <div>
          <h2>Disks</h2>
          <p>Choose which mounted volumes Deep clean should scan. `/` is on by default.</p>
        </div>
        <button className="btn btn-ghost" onClick={onRefresh}>
          Refresh
        </button>
      </div>
      <div className="row-list">
        {disks.map((d) => {
          const pct = d.total_bytes ? (d.used_bytes / d.total_bytes) * 100 : 0;
          const checked = selected.has(d.mount_point);
          return (
            <label className="disk-row" key={d.mount_point}>
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => onToggleMount(d.mount_point, e.target.checked)}
              />
              <div className="disk-row-body">
                <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
                  <div>
                    <strong>{d.mount_point}</strong>
                    {d.name && d.name !== d.mount_point && (
                      <div className="meta disk-device">{d.name}</div>
                    )}
                  </div>
                  <span className="meta">{d.file_system}</span>
                </div>
                <div className="bar">
                  <span style={{ width: `${pct}%` }} />
                </div>
                <div className="meta">
                  {formatBytesLocal(d.available_bytes)} free of {formatBytesLocal(d.total_bytes)}
                  {checked ? " · included in scan" : ""}
                </div>
              </div>
            </label>
          );
        })}
        {!disks.length && <div className="empty">No disks found</div>}
      </div>
    </div>
  );
}

function TrashPanel({
  items,
  onRestore,
  onDelete,
  onEmpty,
}: {
  items: TrashItem[];
  onRestore: (i: TrashItem) => Promise<void>;
  onDelete: (i: TrashItem) => Promise<void>;
  onEmpty: () => Promise<void>;
}) {
  return (
    <div className="panel">
      <div className="panel-header" style={{ display: "flex", justifyContent: "space-between" }}>
        <div>
          <h2>Trash</h2>
          <p>Restore or permanently remove items from the XDG trash.</p>
        </div>
        <button className="btn btn-danger" onClick={() => onEmpty()} disabled={!items.length}>
          Empty trash
        </button>
      </div>
      <div className="row-list">
        {items.map((item) => (
          <div className="trash-row" key={item.trash_path}>
            <div>
              <strong>{item.name}</strong>
              <div className="path meta">{item.original_path || item.trash_path}</div>
              <div className="meta">
                {formatBytesLocal(item.bytes)}
                {item.deleted_at ? ` · ${item.deleted_at}` : ""}
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-ghost" onClick={() => onRestore(item)}>
                Restore
              </button>
              <button className="btn btn-danger" onClick={() => onDelete(item)}>
                Delete
              </button>
            </div>
          </div>
        ))}
        {!items.length && <div className="empty">Trash is empty</div>}
      </div>
    </div>
  );
}

function readSettings(form: HTMLFormElement, config: Config): Config {
  const values = new FormData(form);
  function days(name: string) {
    const value = String(values.get(name)).trim();
    if (!/^\d+$/.test(value) || Number(value) > 0xffffffff) {
      throw new Error("Enter a whole number of days (0 or more).");
    }
    return Number(value);
  }
  function size(name: string, previous: number) {
    const text = String(values.get(name));
    if (text === formatBytesLocal(previous)) return previous;
    const bytes = parseSizeLocal(text);
    if (bytes === null || !Number.isSafeInteger(bytes)) {
      throw new Error("Enter a valid size, such as 1 MB or 5 GB.");
    }
    return bytes;
  }
  return {
    ...config,
    docker_unused_days: days("docker_unused_days"),
    file_unused_days: days("file_unused_days"),
    app_unused_days: days("app_unused_days"),
    min_file_size: size("min_file_size", config.min_file_size),
    min_dupe_size: size("min_dupe_size", config.min_dupe_size),
    confirm_above: size("confirm_above", config.confirm_above),
    dedupe_keep: String(values.get("dedupe_keep")),
    journal_vacuum: String(values.get("journal_vacuum")).trim(),
    never_delete: String(values.get("never_delete")).split("\n").map((line) => line.trim()).filter(Boolean),
    gui_use_trash: values.has("gui_use_trash"),
    include_docker_volumes: values.has("include_docker_volumes"),
    include_hf_cache: values.has("include_hf_cache"),
  };
}

function SettingsPanel({
  config,
  onSave,
  flushRef,
}: {
  config: Config;
  onSave: (next: Config) => Promise<void>;
  flushRef: React.RefObject<FlushSettings | null>;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const revision = useRef(0);
  const savedRevision = useRef(0);
  const pending = useRef<{ revision: number; saved: Promise<boolean> } | null>(null);
  const [status, setStatus] = useState<"saved" | "changed" | "saving" | "error">("saved");
  const [error, setError] = useState("");
  const [formKey, setFormKey] = useState(0);

  const flush = useCallback((): Promise<boolean> => {
    window.clearTimeout(timer.current);
    const currentRevision = revision.current;
    const form = formRef.current;
    if (!form || currentRevision === savedRevision.current) return Promise.resolve(true);
    if (pending.current?.revision === currentRevision) return pending.current.saved;
    let next: Config;
    try {
      next = readSettings(form, config);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus("error");
      return Promise.resolve(false);
    }
    const saved = (pending.current?.saved ?? Promise.resolve(true)).then(async () => {
      try {
        if (revision.current === currentRevision) setStatus("saving");
        await onSave(next);
        savedRevision.current = currentRevision;
        if (revision.current === currentRevision) setStatus("saved");
        return true;
      } catch (e) {
        if (revision.current === currentRevision) {
          setError(e instanceof Error ? e.message : String(e));
          setStatus("error");
        }
        return false;
      } finally {
        if (pending.current?.revision === currentRevision) pending.current = null;
      }
    });
    pending.current = { revision: currentRevision, saved };
    return saved;
  }, [config, onSave]);

  useEffect(() => {
    flushRef.current = async () => {
      let currentRevision;
      do {
        currentRevision = revision.current;
        if (!await flush()) return false;
      } while (revision.current !== currentRevision);
      return true;
    };
    return () => { flushRef.current = null; };
  }, [flush, flushRef]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const checks = [
    ["gui_use_trash", "Move cleaned files to Trash (safer)"],
    ["include_docker_volumes", "Include Docker volumes"],
    ["include_hf_cache", "Allow HuggingFace / torch cache cleanup"],
  ] as const;

  return (
    <form
      className="settings-form"
      key={formKey}
      ref={formRef}
      onChange={() => {
        revision.current += 1;
        setStatus("changed");
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => void (flushRef.current ?? flush)(), 450);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void flush();
      }}
    >
      <div className="panel settings-content">
        <div className="panel-header">
          <h2>Settings</h2>
          <p>Changes are saved automatically to your user config.</p>
        </div>
        <div className="settings-grid">
          <SettingsField label="Docker unused days" name="docker_unused_days" value={config.docker_unused_days} />
          <SettingsField label="File unused days" name="file_unused_days" value={config.file_unused_days} />
          <SettingsField label="App unused days" name="app_unused_days" value={config.app_unused_days} />
          <SettingsField label="Min file size" name="min_file_size" value={formatBytesLocal(config.min_file_size)} />
          <SettingsField label="Min dupe size" name="min_dupe_size" value={formatBytesLocal(config.min_dupe_size)} />
          <div className="field">
            <TipLabel text="Dedupe keep" tip={SETTING_TIPS["Dedupe keep"]} />
            <select name="dedupe_keep" aria-label="Dedupe keep" defaultValue={config.dedupe_keep}>
              <option value="newest">newest</option>
              <option value="oldest">oldest</option>
              <option value="first">first</option>
            </select>
          </div>
          <SettingsField label="Journal vacuum" name="journal_vacuum" value={config.journal_vacuum} />
          <SettingsField label="Confirm above" name="confirm_above" value={formatBytesLocal(config.confirm_above)} />
        </div>
        <div className="field never-delete">
          <TipLabel text="Never delete (patterns)" tip={SETTING_TIPS["Never delete"]} />
          <textarea
            aria-label="Never delete patterns"
            name="never_delete"
            rows={5}
            spellCheck={false}
            defaultValue={config.never_delete.join("\n")}
          />
          <small>
            Always protected as well: system dirs, git repos, Python/conda envs, hidden files,
            libraries (.so), executables, configs and databases.
          </small>
        </div>
        <div>
          {checks.map(([name, label]) => (
            <label key={name} className="check tip-check" data-tip={SETTING_TIPS[label]}>
              <input type="checkbox" name={name} defaultChecked={config[name]} />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="footer-bar settings-footer">
        {status === "error" ? <span role="alert" className="settings-error">{error}</span> : (
          <span className="meta" role="status">
            {status === "saved" ? "Settings saved" : status === "saving" ? "Saving…" : "Unsaved changes"}
          </span>
        )}
        <div className="settings-actions">
          {status === "error" && !pending.current && (
            <button type="button" className="btn btn-ghost" onClick={() => {
              setFormKey((key) => key + 1);
              savedRevision.current = revision.current;
              setStatus("saved");
            }}>Discard changes</button>
          )}
          <button type="submit" className="btn btn-primary" disabled={status === "saved" || status === "saving"}>
            Save settings
          </button>
        </div>
      </div>
    </form>
  );
}

function SettingsField({ label, name, value }: { label: string; name: keyof Config; value: string | number }) {
  return (
    <div className="field">
      <TipLabel text={label} tip={SETTING_TIPS[label]} />
      <input name={name} aria-label={label} defaultValue={value} inputMode={typeof value === "number" ? "numeric" : undefined} />
    </div>
  );
}

function TipLabel({ text, tip }: { text: string; tip: string }) {
  return (
    <label className="tip-label" data-tip={tip}>
      {text}
      <span className="tip-mark" aria-hidden>
        ?
      </span>
    </label>
  );
}
