import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { cmd: string; args: Record<string, unknown> }[] = [];
let answers: Record<string, (a: Record<string, unknown>) => unknown> = {};
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    return answers[cmd]?.(args) ?? null;
  }),
  convertFileSrc: (_: string, s: string) => `${s}://localhost/`,
}));

import { applyFiles, closeFiles, fileProposal, hasScripts, listFiles, MAX_CHANGES, proposeFiles, readFile, textOf, useFileOutcomes } from "./pluginFiles";
import { dismissProposal, reviewProposal, useProposals } from "./pluginProposals";
import { useApp } from "./store";

const shown = (over: object = {}) => useApp.setState({ t: { sysid: 1, compid: 1, firmware: "ardupilot", class: "copter", armed: false, ...over } as never, linkUrl: "udp:x" } as never);
const ID = "dev.example.agent";
const lua = { op: "write", path: "/APM/scripts/a.lua", text: "return 1\n" };
const propose = (changes: unknown = [lua], vehicle: unknown = 1, plugin = ID) => proposeFiles(plugin, "Agent", vehicle, changes, "a  note");
const card = () => useProposals.getState().list[0];

beforeEach(() => {
  calls.length = 0;
  answers = { vehicle_files_check: (a) => (a.changes as unknown[]).map(() => ({ replaces: null, seen: null })), vehicle_files_apply: (a) => ({ done: (a.changes as unknown[]).length, error: null }) };
  useProposals.setState({ list: [], reviewing: null });
  useFileOutcomes.setState({ of: {} });
  shown();
});

describe("the drone's files for plugins", () => {
  it("are read only from the shown, disarmed drone", async () => {
    answers.vehicle_file_list = () => ({ entries: [{ name: "a.lua", dir: false, size: 3 }], problem: null });
    expect(await listFiles(1, "/APM/scripts")).toEqual({ path: "/APM/scripts", entries: [{ name: "a.lua", dir: false, size: 3 }] });
    await expect(listFiles(2, "/APM")).rejects.toThrow(/shows drone 1, not 2/);
    await expect(listFiles(undefined, "/APM")).rejects.toThrow(/sysid/);
    shown({ armed: true });
    await expect(listFiles(1, "/APM")).rejects.toThrow(/armed/);
    await expect(readFile(1, "/APM/a.txt")).rejects.toThrow(/armed/);
    await expect(propose()).rejects.toThrow(/armed/);
    useApp.setState({ t: null } as never);
    await expect(readFile(1, "/APM/a.txt")).rejects.toThrow(/no vehicle/);
    expect(calls).toEqual([{ cmd: "vehicle_file_list", args: { path: "/APM/scripts", expect: 1 } }]);
  });

  it("come as text, or as base64 when they aren't", async () => {
    answers.vehicle_file_read = () => new TextEncoder().encode("a = 'æ'\n").buffer;
    expect(await readFile(1, "/a.lua")).toEqual({ path: "/a.lua", size: 9, text: "a = 'æ'\n" });
    expect(calls.at(-1)).toMatchObject({ cmd: "vehicle_file_read", args: { path: "/a.lua", max: 512 * 1024, expect: 1 } });
    answers.vehicle_file_read = () => new Uint8Array([0, 255, 1]).buffer;
    expect(await readFile(1, "/a.bin")).toEqual({ path: "/a.bin", size: 3, base64: "AP8B" });
    expect(textOf(new Uint8Array([65, 0]))).toBeNull();
    answers.vehicle_file_read = () => Promise.reject({ code: "bad_file", detail: "/a.bin is larger than 512 KB" });
    await expect(readFile(1, "/a.bin")).rejects.toThrow(/512 KB/);
  });
});

describe("file changes a plugin proposes", () => {
  it("wait for the pilot: a card, a look at each file, then their button", async () => {
    answers.vehicle_files_check = () => [{ replaces: 12, seen: "12:0a" }, { replaces: null, seen: null }];
    const r = await propose([lua, { op: "write", path: "/APM/b.bin", base64: "AP8=" }]);
    expect(r.changes).toBe(2);
    expect(card()).toMatchObject({ kind: "files", note: "a note", pluginName: "Agent" });
    expect(card().files![1]).toEqual({ change: { op: "write", path: "/APM/b.bin", data: [0, 255] }, replaces: null, seen: null });
    expect(hasScripts(card().files!)).toBe(true);
    expect(fileProposal(ID, r.id)).toEqual({ state: "waiting", done: 0 });
    expect(() => fileProposal("dev.example.other", r.id)).toThrow(/no such/);

    // Review only opens the dialog.
    expect(reviewProposal(card())).toBe("ok");
    expect(useProposals.getState().reviewing).toBe(r.id);
    expect(calls.some((c) => c.cmd === "vehicle_files_apply")).toBe(false);
    // Nothing takes the place of what the pilot is looking at.
    await expect(propose()).rejects.toThrow(/reviewing/);

    await applyFiles(card());
    expect(calls.at(-1)).toMatchObject({ cmd: "vehicle_files_apply", args: { seen: ["12:0a", null], expect: 1 } });
    expect(fileProposal(ID, r.id)).toEqual({ state: "done", done: 2 });
    // A second press does nothing.
    const n = calls.length;
    await applyFiles(card());
    expect(calls.length).toBe(n);
    closeFiles(card());
    expect(useProposals.getState()).toMatchObject({ list: [], reviewing: null });
    expect(fileProposal(ID, r.id).state).toBe("done");
  });

  it("are never made on another drone or an armed one", async () => {
    const r = await propose();
    shown({ armed: true });
    await applyFiles(card());
    shown({ sysid: 2 });
    await applyFiles(card());
    expect(reviewProposal(card())).toBe("otherVehicle");
    expect(calls.some((c) => c.cmd === "vehicle_files_apply")).toBe(false);
    expect(fileProposal(ID, r.id).state).toBe("waiting");
    // Another drone picked while the folders were read: no card.
    shown();
    useProposals.setState({ list: [] });
    answers.vehicle_files_check = () => {
      shown({ sysid: 2 });
      return [{ replaces: null, seen: null }];
    };
    await expect(propose()).rejects.toThrow(/another drone/);
    expect(useProposals.getState().list).toEqual([]);
  });

  it("tell the plugin when they stop halfway or are turned down", async () => {
    answers.vehicle_files_apply = () => ({ done: 1, error: { code: "timeout", detail: "ftp" } });
    const a = await propose([lua, { op: "delete", path: "/APM/x" }]);
    await applyFiles(card());
    expect(fileProposal(ID, a.id)).toMatchObject({ state: "failed", done: 1, error: expect.any(String) });
    dismissProposal(a.id);
    const b = await propose();
    // Closing the dialog keeps the card; Dismiss ends it.
    reviewProposal(card());
    closeFiles(card());
    expect(useProposals.getState().list).toHaveLength(1);
    dismissProposal(b.id);
    expect(fileProposal(ID, b.id).state).toBe("dismissed");
  });

  it("must be complete, and possible on the drone", async () => {
    for (const [changes, why] of [
      [[], /changes: 1 to/],
      [Array(MAX_CHANGES + 1).fill(lua), /changes: 1 to/],
      ["x", /changes/],
      [[{ op: "chmod", path: "/a" }], /op is/],
      [[{ op: "write", path: "/a" }], /text or base64/],
      [[{ op: "write", path: "/a", text: "a", base64: "AA==" }], /text or base64/],
      [[{ op: "write", path: "/a", base64: "%" }], /base64/],
      [[{ op: "rename", from: "/a" }], /to is missing/],
      [[null], /op is/],
    ] as const)
      await expect(propose(changes)).rejects.toThrow(why);
    expect(calls).toEqual([]);
    answers.vehicle_files_check = () => Promise.reject({ code: "bad_file", detail: "there is no folder /none" });
    await expect(propose()).rejects.toThrow(/no folder/);
    expect(useProposals.getState().list).toEqual([]);
  });
});
