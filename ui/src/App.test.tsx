import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App from "./App";
import * as api from "./api";
import type { Action } from "./types";

describe("App navigation", () => {
  it("has Overview and Docker tabs next to the existing panels", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Deep cleanup" });
    const sidebar = within(screen.getByRole("complementary"));
    const nav = ["Deep clean", "Review", "Overview", "Docker", "Disks", "Trash", "Settings"];
    expect(sidebar.getAllByRole("button").map((b) => b.textContent)).toEqual(nav);

    await user.click(sidebar.getByRole("button", { name: "Overview" }));
    expect(screen.getByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(sidebar.getByRole("button", { name: "Overview" })).toHaveClass("active");

    await user.click(sidebar.getByRole("button", { name: "Docker" }));
    expect(screen.getByRole("heading", { name: "Docker" })).toBeInTheDocument();
    await screen.findByRole("table", { name: "Docker images" });

    await user.click(sidebar.getByRole("button", { name: "Deep clean" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Deep cleanup" })).toBeInTheDocument());
  });
});

it("confirms mixed cleanup, reports failures and keeps failed items available for retry", async () => {
  const cache: Action = {
    id: "cache", phase: "caches", kind: "delete_file", path: "/tmp/old-cache", bytes: 1024, detail: "",
  };
  const snap: Action = {
    id: "snap", phase: "apps", kind: "snap_remove", path: "remmina", bytes: 0, detail: "",
  };
  const scan = vi.spyOn(api, "apiStartScan").mockResolvedValue({
    total_bytes: 1024,
    results: [cache, snap].map((action) => ({
      name: action.phase, reclaimable_bytes: action.bytes, actions: [action], notes: [],
    })),
  });
  const clean = vi.spyOn(api, "apiApplySelected").mockResolvedValue({
    completed_ids: [cache.id],
    summary: {
      files_deleted: 1, bytes_reclaimed: 0, bytes_trashed: 1024, failures: 1, skipped: 0,
      by_phase: [["caches", 0]],
      issues: [{ id: snap.id, phase: snap.phase, path: snap.path, message: "Access denied" }],
    },
  });
  try {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /^Scan$/ }));
    await user.click(screen.getByRole("button", { name: /^Clean$/ }));
    const confirmation = screen.getByRole("dialog", { name: "Clean selected items?" });
    expect(confirmation).toHaveTextContent("Selected files will move to Trash.");
    expect(confirmation).toHaveTextContent("Uninstall Snap · remmina");
    expect(confirmation).toHaveTextContent("authentication", { normalizeWhitespace: true });
    expect(clean).not.toHaveBeenCalled();
    await user.click(within(confirmation).getByRole("button", { name: "Clean" }));
    expect(clean).toHaveBeenCalledWith(expect.anything(), [cache, snap]);

    const report = await screen.findByRole("dialog", { name: "Cleanup results" });
    expect(report).toHaveTextContent("1 item cleaned · 1 failed");
    expect(report).toHaveTextContent("1.0KB moved to Trash");
    expect(report).toHaveTextContent("remmina");
    expect(report).toHaveTextContent("Access denied");
    await user.click(within(report).getByRole("button", { name: "Done" }));
    await user.click(within(screen.getByRole("complementary")).getByRole("button", { name: "Review" }));
    expect(screen.getByText("remmina")).toBeInTheDocument();
    expect(screen.queryByText("/tmp/old-cache")).not.toBeInTheDocument();
    expect(screen.getByText("1 selected", { selector: ".footer-bar .meta" })).toBeInTheDocument();
  } finally {
    scan.mockRestore();
    clean.mockRestore();
  }
});

it("saves settings when leaving the panel and loads them after restart", async () => {
  const user = userEvent.setup();
  let stored = await api.apiGetConfig();
  const load = vi.spyOn(api, "apiGetConfig").mockImplementation(async () => stored);
  const save = vi.spyOn(api, "apiSaveConfig").mockImplementation(async (next) => {
    stored = next;
  });
  const first = render(<App />);
  try {
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    const days = screen.getByRole("textbox", { name: "Docker unused days" });
    await user.clear(days);
    await user.type(days, "27");
    const patterns = screen.getByRole("textbox", { name: "Never delete patterns" });
    await user.type(patterns, "*.co");
    await user.click(screen.getByRole("button", { name: "Deep clean" }));
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
      docker_unused_days: 27,
      never_delete: ["*.co"],
    }));
    first.unmount();

    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    expect(screen.getByRole("textbox", { name: "Docker unused days" })).toHaveValue("27");
    expect(screen.getByRole("textbox", { name: "Never delete patterns" })).toHaveValue("*.co");
  } finally {
    load.mockRestore();
    save.mockRestore();
  }
});
