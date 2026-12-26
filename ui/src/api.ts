import { invoke } from "@tauri-apps/api/core";
import {
  mockDockerInventory,
  mockDockerPruneCache,
  mockDockerRemoveImages,
  mockInUse,
  mockListing,
  mockOverviewDelete,
  mockOverviewScan,
  mockTracker,
} from "./mocks";
import type {
  Action,
  ApplySummary,
  Config,
  DeleteOutcome,
  DirListing,
  DiskInfo,
  DockerInventory,
  InUse,
  OverviewScanDone,
  PhaseResult,
  TrackerStatus,
  TrashItem,
} from "./types";

const browser = typeof window !== "undefined" && !(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

const mockConfig = (): Config => ({
  apply: false,
  yes: false,
  docker_unused_days: 14,
  file_unused_days: 60,
  app_unused_days: 60,
  min_file_size: 1024 * 1024,
  min_dupe_size: 1024 * 1024,
  dedupe_keep: "newest",
  extra_roots: [],
  scan_mounts: ["/"],
  dedupe_roots: [],
  protect_globs: [],
  never_delete: [],
  protect_apps: [],
  skip_docker: false,
  skip_caches: false,
  skip_files: false,
  skip_apps: false,
  skip_dupes: false,
  skip_media: false,
  journal_vacuum: "7d",
  include_docker_volumes: false,
  include_hf_cache: false,
  include_opt_apps: false,
  confirm_above: 5 * 1024 ** 3,
  cross_fs: false,
  home: "/home/user",
  cmd_timeout_sec: 120,
  docker_timeout_sec: 600,
  include_pkg_managers: false,
  gui_use_trash: true,
});

export async function apiGetConfig(): Promise<Config> {
  if (browser) return mockConfig();
  return invoke("get_config");
}

export async function apiSaveConfig(config: Config): Promise<void> {
  if (browser) return;
  return invoke("save_config", { config });
}

export async function apiListDisks(): Promise<DiskInfo[]> {
  if (browser) {
    return [
      {
        name: "/dev/nvme1n1p1",
        mount_point: "/",
        total_bytes: 512 * 1024 ** 3,
        available_bytes: 180 * 1024 ** 3,
        used_bytes: 332 * 1024 ** 3,
        file_system: "ext4",
        is_removable: false,
      },
      {
        name: "/dev/nvme0n1p1",
        mount_point: "/media/user/data",
        total_bytes: 1024 * 1024 ** 3,
        available_bytes: 500 * 1024 ** 3,
        used_bytes: 524 * 1024 ** 3,
        file_system: "ext4",
        is_removable: false,
      },
    ];
  }
  return invoke("list_disks");
}

export async function apiListTrash(): Promise<TrashItem[]> {
  if (browser) return [];
  return invoke("list_trash");
}

export async function apiRestoreTrash(item: TrashItem): Promise<void> {
  return invoke("restore_trash", { item });
}

export async function apiDeleteTrash(item: TrashItem): Promise<void> {
  return invoke("delete_trash", { item });
}

export async function apiEmptyTrash(): Promise<number> {
  return invoke("empty_trash");
}

export async function apiStartScan(config: Config): Promise<{ results: PhaseResult[]; total_bytes: number }> {
  if (browser) {
    await new Promise((r) => setTimeout(r, 400));
    const large =
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("large") === "1";

    if (large) {
      const fileActions: Action[] = Array.from({ length: 2500 }, (_, i) => ({
        id: `file-${i}`,
        phase: "files",
        kind: "delete_file",
        path: `/home/user/.cache/blob-${i}`,
        bytes: 40 * 1024 * 1024,
        detail: "unused >60d",
      }));
      const dockerBytes = 115.8 * 1024 ** 3;
      const filesBytes = fileActions.reduce((s, a) => s + a.bytes, 0);
      return {
        total_bytes: dockerBytes + filesBytes,
        results: [
          {
            name: "docker",
            reclaimable_bytes: dockerBytes,
            notes: [],
            actions: [
              {
                id: "docker-1",
                phase: "docker",
                kind: "docker_cmd",
                path: "image_prune",
                bytes: dockerBytes,
                detail: "unused images",
                command: ["docker", "image", "prune", "-a"],
              },
            ],
          },
          { name: "caches", reclaimable_bytes: 0, notes: [], actions: [] },
          {
            name: "files",
            reclaimable_bytes: filesBytes,
            notes: [],
            actions: fileActions,
          },
          { name: "apps", reclaimable_bytes: 0, notes: [], actions: [] },
          { name: "dupes", reclaimable_bytes: 0, notes: [], actions: [] },
          { name: "media", reclaimable_bytes: 0, notes: [], actions: [] },
        ],
      };
    }

    return {
      total_bytes: 2.4 * 1024 ** 3,
      results: [
        {
          name: "caches",
          reclaimable_bytes: 1.2 * 1024 ** 3,
          notes: [],
          actions: [
            {
              id: "1",
              phase: "caches",
              kind: "delete_tree",
              path: "/home/user/.cache/old",
              bytes: 1.2 * 1024 ** 3,
              detail: "unused >60d",
            },
          ],
        },
        {
          name: "media",
          reclaimable_bytes: 1.2 * 1024 ** 3,
          notes: ["Downloads: 3 candidates"],
          actions: [
            {
              id: "2",
              phase: "media",
              kind: "delete_file",
              path: "/home/user/Downloads/old.iso",
              bytes: 1.2 * 1024 ** 3,
              detail: "Downloads: large+unused",
            },
          ],
        },
      ],
    };
  }
  return invoke("start_scan", { config });
}

export async function apiApplySelected(config: Config, actions: Action[]): Promise<{ summary: ApplySummary; completed_ids: string[] }> {
  if (browser) {
    const isTrashed = (a: Action) => config.gui_use_trash && ["delete_file", "delete_tree"].includes(a.kind);
    const byPhase: Record<string, number> = {};
    let trashed = 0;
    for (const action of actions) {
      if (isTrashed(action)) trashed += action.bytes;
      byPhase[action.phase] = (byPhase[action.phase] ?? 0) + (isTrashed(action) ? 0 : action.bytes);
    }
    return {
      completed_ids: actions.map((a) => a.id),
      summary: {
        files_deleted: actions.length,
        bytes_reclaimed: Object.values(byPhase).reduce((sum, bytes) => sum + bytes, 0),
        failures: 0,
        skipped: 0,
        bytes_trashed: trashed,
        issues: [],
        by_phase: Object.entries(byPhase),
      },
    };
  }
  return invoke("apply_selected", { config, actions });
}

export async function apiFormatBytes(n: number): Promise<string> {
  if (browser) return formatBytesLocal(n);
  return invoke("format_bytes_cmd", { n });
}

export async function apiOpenPath(path: string): Promise<void> {
  if (browser) return;
  return invoke("open_path", { path });
}

export async function apiOverviewScan(path: string, crossFs: boolean): Promise<OverviewScanDone> {
  if (browser) return mockOverviewScan(path);
  return invoke("overview_scan", { path, crossFs });
}

export async function apiOverviewCancel(): Promise<void> {
  if (browser) return;
  return invoke("overview_cancel");
}

export async function apiOverviewList(path: string): Promise<DirListing> {
  if (browser) return mockListing(path);
  return invoke("overview_list", { path });
}

export async function apiOverviewInUse(paths: string[]): Promise<InUse[]> {
  if (browser) return mockInUse(paths);
  return invoke("overview_in_use", { paths });
}

export async function apiOverviewDelete(paths: string[], useTrash: boolean): Promise<{ outcome: DeleteOutcome }> {
  if (browser) return { outcome: await mockOverviewDelete(paths, useTrash) };
  return invoke("overview_delete", { paths, useTrash });
}

export async function apiDockerInventory(days: number): Promise<DockerInventory> {
  if (browser) return mockDockerInventory(days);
  return invoke("docker_inventory", { days });
}

function mockSummary(bytes: number, items: number): ApplySummary {
  return { files_deleted: items, bytes_reclaimed: bytes, failures: 0, skipped: 0, bytes_trashed: 0, issues: [], by_phase: [["docker", bytes]] };
}

export async function apiDockerRemoveImages(ids: string[]): Promise<ApplySummary> {
  if (browser) return mockSummary(await mockDockerRemoveImages(ids), ids.length);
  return invoke("docker_remove_images", { ids });
}

export async function apiDockerPruneBuildCache(days: number, estimateBytes: number): Promise<ApplySummary> {
  if (browser) return mockSummary(await mockDockerPruneCache(), 1);
  return invoke("docker_prune_build_cache", { days, estimateBytes });
}

export async function apiDockerTrackerInstall(): Promise<TrackerStatus> {
  if (browser) return mockTracker(true);
  return invoke("docker_tracker_install");
}

export async function apiDockerTrackerUninstall(): Promise<TrackerStatus> {
  if (browser) return mockTracker(false);
  return invoke("docker_tracker_uninstall");
}

/** Parse human sizes like `1mb`, `0.5kb`, `3.4Gb` (binary 1024ⁿ). Mirrors Rust `parse_size`. */
export function parseSizeLocal(s: string): number | null {
  const cleaned = s.trim().replace(/ /g, "");
  if (!cleaned) return null;
  const m = cleaned.match(/^(\d+(?:\.\d+)?)([kmgt]?b?)?$/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = (m[2] || "").toUpperCase().replace(/B+$/, "");
  const mult =
    unit === ""
      ? 1
      : unit === "K"
        ? 1024
        : unit === "M"
          ? 1024 ** 2
          : unit === "G"
            ? 1024 ** 3
            : unit === "T"
              ? 1024 ** 4
              : null;
  if (mult === null) return null;
  return Math.trunc(num * mult);
}

export function formatBytesLocal(n: number): string {
  const abs = Math.abs(n);
  for (const [u, d] of [
    ["TB", 1024 ** 4],
    ["GB", 1024 ** 3],
    ["MB", 1024 ** 2],
    ["KB", 1024],
  ] as const) {
    if (abs >= d) return `${(n / d).toFixed(1)}${u}`;
  }
  return `${n}B`;
}
