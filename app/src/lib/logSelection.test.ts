import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { LibraryFile, LogSummary } from "./logLibrary";
import { clearTicks, deleteLogs, flightsIn, GB, limitWouldDelete, logBytes, matchesPick, needsSummary, pathRange, tick, tickClick, undoDelete, useLogSelection } from "./logSelection";
import { changeLogFolder, configureLogging, setLogLimit, useLogs } from "./logs";
import { answer, useConfirm } from "./safety";
import { useApp } from "./store";

const NOW = Date.UTC(2026, 11, 24);
const DAY = 86_400_000;
const file = (name: string, p: Partial<LibraryFile> & { days?: number } = {}): LibraryFile => {
  const us = (NOW - (p.days ?? 1) * DAY) * 1000;
  return { path: `/l/${name}`, name, kind: name.endsWith(".bin") ? "bin" : "tlog", size: 1000, modified_us: us, start_us: us, duration_s: 600, bookmarks: 0, kept: false, side_bytes: 0, ...p };
};
const sum = (flight_s: number, duration_s = 600) => ({ flight_s, duration_s }) as LogSummary;

beforeEach(() => {
  clearTicks();
  useLogSelection.setState({ undo: null, asking: null });
  invoke.mockReset();
});

describe("quick picks", () => {
  it("never armed: only recorded logs whose summary says so", () => {
    const f = file("a.tlog");
    expect(matchesPick(f, sum(0), "bench", NOW)).toBe(true);
    expect(matchesPick(f, sum(20), "bench", NOW)).toBe(false);
    // Can't be read: nobody knows, so it isn't picked.
    expect(matchesPick(f, false, "bench", NOW)).toBe(false);
    expect(matchesPick(file("a.bin"), sum(0), "bench", NOW)).toBe(false);
    expect(needsSummary(f, undefined, "bench")).toBe(true);
    expect(needsSummary(f, false, "bench")).toBe(false);
  });

  it("short and old", () => {
    expect(matchesPick(file("a.tlog", { duration_s: 59 }), undefined, "short", NOW)).toBe(true);
    expect(matchesPick(file("a.tlog", { duration_s: 60 }), undefined, "short", NOW)).toBe(false);
    // A downloaded log's length is only in its summary.
    expect(needsSummary(file("a.bin"), null, "short")).toBe(true);
    expect(matchesPick(file("a.bin", { duration_s: 0 }), false, "short", NOW)).toBe(false);
    expect(matchesPick(file("a.bin", { duration_s: 0 }), sum(5, 10), "short", NOW)).toBe(true);
    expect(matchesPick(file("a.tlog", { days: 31 }), undefined, "old", NOW)).toBe(true);
    expect(matchesPick(file("a.tlog", { days: 29 }), undefined, "old", NOW)).toBe(false);
  });

  it("leave out kept logs, except All", () => {
    const f = file("a.tlog", { kept: true, days: 99, duration_s: 1 });
    expect((["bench", "short", "old"] as const).some((p) => matchesPick(f, sum(0), p, NOW))).toBe(false);
    expect(matchesPick(f, undefined, "all", NOW)).toBe(true);
  });
});

describe("ticking", () => {
  const list = ["a", "b", "c", "d"].map((n) => file(`${n}.tlog`));
  const ticked = () => [...useLogSelection.getState().ticked].map((p) => p[3]).sort().join("");

  it("shift ticks the range either way", () => {
    tickClick(list, "/l/c.tlog", false);
    tickClick(list, "/l/a.tlog", true);
    expect(ticked()).toBe("abc");
    tickClick(list, "/l/b.tlog", false);
    expect(ticked()).toBe("ac");
    tickClick(list, "/l/d.tlog", true);
    expect(ticked()).toBe("abcd");
  });

  it("a range from a log that is no longer listed is just the one clicked", () => {
    expect(pathRange(list, "/l/x.tlog", "/l/b.tlog")).toEqual(["/l/b.tlog"]);
    expect(pathRange(list, "/l/a.tlog", "/l/x.tlog")).toEqual([]);
  });
});

describe("before deleting", () => {
  it("counts flights and what isn't read yet", () => {
    const l = ["a", "b", "c", "d"].map((n) => file(`${n}.tlog`));
    const r = flightsIn(l, { "/l/a.tlog": sum(60), "/l/b.tlog": sum(0), "/l/c.tlog": null });
    expect([r.flights.map((f) => f.name), r.armed_s, r.unread]).toEqual([["a.tlog"], 60, 2]);
  });

  it("previews the limits the way the core applies them", () => {
    const l = [
      file("crash.tlog", { size: GB, days: 90, kept: true }),
      file("old.tlog", { size: GB, side_bytes: 2 * GB, days: 80 }),
      file("mid.tlog", { size: GB, days: 70 }),
      file("v.bin", { size: 50 * GB, days: 99 }),
      file("new.tlog", { size: GB, days: 1 }),
      file("live.tlog", { size: GB, days: 0 }),
    ];
    const names = (limit: { days?: number; gb?: number }) => limitWouldDelete(l, limit, "/l/live.tlog", NOW).map((f) => f.name);
    expect(names({ gb: 6 })).toEqual([]);
    expect(names({ gb: 5 })).toEqual(["old.tlog"]);
    expect(names({ gb: 1 })).toEqual(["old.tlog", "mid.tlog"]);
    expect(names({ days: 75 })).toEqual(["old.tlog"]);
    expect(names({ days: 0 })).toEqual([]);
    expect(names({ gb: 0 })).toEqual([]);
    expect(logBytes(l[1])).toBe(3 * GB);
  });
});

describe("actions", () => {
  it("offers undo for what went and says what stayed", async () => {
    useApp.setState({ toasts: [] });
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "logs_delete") return { batch: "7", deleted: 1, bytes: 1000, left: [{ path: "C:\\l\\b.tlog", reason: "failed", detail: "in use" }] };
      if (cmd === "logs_undelete") return 1;
      return [];
    });
    tick(["/l/a.tlog", "C:\\l\\b.tlog"], true);
    await deleteLogs(["/l/a.tlog", "C:\\l\\b.tlog"]);
    expect(useLogSelection.getState().ticked.size).toBe(0);
    expect(useApp.getState().toasts.at(-1)?.text).toContain("b.tlog: in use");
    await undoDelete();
    expect(invoke).toHaveBeenCalledWith("logs_undelete", { batch: "7" });
    expect(useLogSelection.getState().undo).toBeNull();
  });

  it("asks before a limit deletes logs, and only then", async () => {
    let files = [file("a.tlog", { size: 6 * GB, days: 9 }), file("b.tlog", { size: GB, days: 1 })];
    const configured: unknown[] = [];
    invoke.mockImplementation(async (cmd: string, args: { maxTotalMb: number }) => {
      if (cmd === "logs_library") return files;
      if (cmd === "logs_configure") configured.push(args.maxTotalMb);
      return { enabled: true, path: null };
    });
    useLogs.setState({ status: null });
    const p = setLogLimit({ maxTotalGB: 5 });
    await vi.waitFor(() => expect(useConfirm.getState().pending?.vars?.count).toBe(1));
    answer(false);
    await p;
    expect(configured).toEqual([]);
    await setLogLimit({ maxTotalGB: 10 });
    expect(configured).toEqual([10 * 1024]);
    files = [];
    await setLogLimit({ maxTotalGB: 5 });
    expect(configured).toEqual([10 * 1024, 5 * 1024]);
  });

  it("asks before a folder change deletes the logs already in the new folder", async () => {
    let over = { count: 3, bytes: 3 * GB };
    let fail = false;
    const dirs: unknown[] = [];
    invoke.mockImplementation(async (cmd: string, args: { dir?: string }) => {
      if (cmd === "logs_limit_preview") {
        if (fail) throw { kind: "io", message: "no such folder" };
        return over;
      }
      if (cmd === "logs_configure") dirs.push(args.dir);
      if (cmd === "logs_library") return [];
      return { enabled: true, path: null };
    });
    useApp.setState({ toasts: [] });
    const mem = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) });
    await configureLogging({ dir: "/logs", maxAgeDays: 30, maxTotalGB: 0 });
    dirs.length = 0;
    // No: the folder stays and nothing is deleted.
    const no = changeLogFolder("/archive");
    await vi.waitFor(() => expect(useConfirm.getState().pending?.key).toBe("logFolder"));
    expect(useConfirm.getState().pending?.vars).toEqual({ count: 3, size: expect.stringContaining("3") });
    expect(invoke).toHaveBeenCalledWith("logs_limit_preview", { dir: "/archive", maxAgeDays: 30, maxTotalMb: 0 });
    answer(false);
    expect(await no).toBe(false);
    expect(dirs).toEqual([]);
    // Yes: the folder changes.
    const yes = changeLogFolder("/archive");
    await vi.waitFor(() => expect(useConfirm.getState().pending?.key).toBe("logFolder"));
    answer(true);
    expect(await yes).toBe(true);
    expect(dirs).toEqual(["/archive"]);
    // Nothing over the limit there: no question.
    over = { count: 0, bytes: 0 };
    expect(await changeLogFolder("/new")).toBe(true);
    expect(useConfirm.getState().pending).toBeNull();
    // What would go can't be read: the folder stays, with the reason.
    fail = true;
    expect(await changeLogFolder("/gone")).toBe(false);
    expect(useApp.getState().toasts.at(-1)?.kind).toBe("error");
    expect(dirs).toEqual(["/archive", "/new"]);
    // Without a limit nothing is deleted, so nothing is looked up.
    await configureLogging({ maxAgeDays: 0 });
    invoke.mockClear();
    expect(await changeLogFolder("/other")).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith("logs_limit_preview", expect.anything());
    vi.unstubAllGlobals();
  });
});
