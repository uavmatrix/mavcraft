// The vehicle's files for full-access plugins (`vehicle.files`: files.list,
// files.read, files.propose, files.proposal), such as the Agent MCP. Only the
// vehicle MavCraft shows, only while it is disarmed. Reading is direct; a
// change is a proposal: a card, then a dialog that shows every file with its
// contents (components/PluginFilesDialog.tsx), and only the pilot's button
// there makes the changes. The core checks paths and what is on the vehicle
// (mavcraft-core file_changes.rs), once for the card and again before the
// first change.
import { create } from "zustand";
import { errorText } from "./actions";
import { vehicleKey } from "./ai/context";
import { addProposal, dismissProposal, mainOnlyCall, noteOf, Refused, useProposals, type Proposal, type ProposedFile } from "./pluginProposals";
import { useApp } from "./store";
import { tools, useTools, type FileChange } from "./tools";

/** The largest file files.read gives (native_api.rs MAX_FILE_BYTES). */
export const MAX_READ = 512 * 1024;
export const MAX_CHANGES = 50;

export type FilesState = "waiting" | "working" | "done" | "failed" | "dismissed";
interface Outcome {
  plugin: string;
  state: FilesState;
  /** Changes made. */
  done: number;
  error?: string;
}
/** How each file proposal went, for the plugin that asks and the dialog. */
export const useFileOutcomes = create<{ of: Record<number, Outcome> }>(() => ({ of: {} }));

function outcome(id: number, o: Partial<Outcome>) {
  useFileOutcomes.setState((s) => (s.of[id] ? { of: { ...s.of, [id]: { ...s.of[id], ...o } } } : s));
}

// A card closed, replaced by a newer one or taken away with its plugin.
useProposals.subscribe((s) => {
  for (const [id, o] of Object.entries(useFileOutcomes.getState().of)) {
    if (o.state === "waiting" && !s.list.some((p) => p.id === Number(id))) outcome(Number(id), { state: "dismissed" });
  }
});

/** The shown vehicle, if it is the one asked for and disarmed. */
function vehicleOf(raw: unknown): string {
  const t = useApp.getState().t;
  const key = vehicleKey();
  if (!t || !key) throw new Refused("no vehicle");
  if (typeof raw !== "number") throw new Refused("vehicle: the sysid of the drone shown in MavCraft");
  if (raw !== t.sysid) throw new Refused(`MavCraft shows drone ${t.sysid}, not ${raw}: only the shown drone's files can be reached`);
  if (t.armed) throw new Refused("the drone is armed: its files can be reached once it is disarmed");
  return key;
}

const pathOf = (v: unknown): string => {
  if (typeof v !== "string" || !v || v.length > 200) throw new Refused("path: a full path on the drone, such as /APM/scripts");
  return v;
};

const reason = (e: unknown) => new Refused(e instanceof Refused ? e.message : errorText(e));

export async function listFiles(vehicle: unknown, path: unknown) {
  vehicleOf(vehicle);
  const p = pathOf(path);
  try {
    const l = await tools.fileList(p);
    return { path: p, entries: l.entries, ...(l.problem ? { problem: l.problem } : {}) };
  } catch (e) {
    throw reason(e);
  }
}

/** Text when the bytes are plain UTF-8 text, else null. */
export function textOf(data: Uint8Array): string | null {
  try {
    const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    // eslint-disable-next-line no-control-regex
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s) ? null : s;
  } catch {
    return null;
  }
}

function toBase64(data: Uint8Array): string {
  let s = "";
  for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function readFile(vehicle: unknown, path: unknown) {
  vehicleOf(vehicle);
  const p = pathOf(path);
  let data: Uint8Array;
  try {
    data = new Uint8Array(await tools.fileRead(p, MAX_READ));
  } catch (e) {
    throw reason(e);
  }
  const text = textOf(data);
  return { path: p, size: data.length, ...(text === null ? { base64: toBase64(data) } : { text }) };
}

function changeOf(raw: unknown, i: number): FileChange {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const at = `change ${i + 1}`;
  const path = (v: unknown, what: string) => {
    if (typeof v !== "string" || !v) throw new Refused(`${at}: ${what} is missing`);
    return v;
  };
  switch (r.op) {
    case "write": {
      const p = path(r.path, "path");
      if ((typeof r.text === "string") === (typeof r.base64 === "string")) throw new Refused(`${at}: give either text or base64`);
      if (typeof r.text === "string") return { op: "write", path: p, data: Array.from(new TextEncoder().encode(r.text)) };
      let bin: string;
      try {
        bin = atob(r.base64 as string);
      } catch {
        throw new Refused(`${at}: base64 can't be read`);
      }
      return { op: "write", path: p, data: Array.from(bin, (c) => c.charCodeAt(0)) };
    }
    case "delete":
      return { op: "delete", path: path(r.path, "path") };
    case "mkdir":
      return { op: "mkdir", path: path(r.path, "path") };
    case "rename":
      return { op: "rename", from: path(r.from, "from"), to: path(r.to, "to") };
    default:
      throw new Refused(`${at}: op is write, delete, mkdir or rename`);
  }
}

/** Look at a plugin's file changes on the vehicle and put up their card. */
export async function proposeFiles(plugin: string, pluginName: string, vehicle: unknown, changes: unknown, note: unknown): Promise<{ id: number; changes: number }> {
  mainOnlyCall();
  const key = vehicleOf(vehicle);
  if (!Array.isArray(changes) || !changes.length || changes.length > MAX_CHANGES) throw new Refused(`changes: 1 to ${MAX_CHANGES}`);
  const list = changes.map(changeOf);
  let seen: { replaces: number | null; seen: string | null }[];
  try {
    seen = await tools.filesCheck(list);
  } catch (e) {
    throw reason(e);
  }
  // Another drone was picked while the folders were read.
  if (vehicleKey() !== key) throw new Refused("another drone is shown now");
  // Never swap what the pilot is looking at, or making, for something else.
  const open = useProposals.getState();
  if (open.list.some((p) => p.plugin === plugin && p.kind === "files" && p.id === open.reviewing)) throw new Refused("the pilot is reviewing the last file changes; wait for them (files.proposal)");
  const files: ProposedFile[] = list.map((change, i) => ({ change, ...seen[i] }));
  const id = addProposal({ plugin, pluginName, kind: "files", vehicle: key, note: noteOf(note), files });
  useFileOutcomes.setState((s) => ({ of: { ...s.of, [id]: { plugin, state: "waiting", done: 0 } } }));
  return { id, changes: files.length };
}

export function fileProposal(plugin: string, id: unknown) {
  const o = useFileOutcomes.getState().of[Number(id)];
  if (!o || o.plugin !== plugin) throw new Refused("no such proposal");
  return { state: o.state, done: o.done, ...(o.error ? { error: o.error } : {}) };
}

export const pathOfChange = (c: FileChange) => (c.op === "rename" ? c.from : c.path);

/** The files a proposal puts on the vehicle that the flight controller runs. */
export const hasScripts = (files: ProposedFile[]) => files.some(({ change: c }) => /\.lua$/i.test(c.op === "write" ? c.path : c.op === "rename" ? c.to : ""));

/** The pilot closed the dialog. */
export function closeFiles(p: Proposal) {
  if (useFileOutcomes.getState().of[p.id]?.state === "working") return;
  const done = useFileOutcomes.getState().of[p.id]?.state !== "waiting";
  useProposals.setState({ reviewing: null });
  if (done) dismissProposal(p.id);
}

/** The pilot pressed the button: make the changes, in order. */
export async function applyFiles(p: Proposal): Promise<void> {
  const files = p.files ?? [];
  if (useFileOutcomes.getState().of[p.id]?.state !== "waiting" || vehicleKey() !== p.vehicle || useApp.getState().t?.armed) return;
  outcome(p.id, { state: "working" });
  try {
    const r = await tools.filesApply(
      files.map((f) => f.change),
      files.map((f) => f.seen),
    );
    outcome(p.id, r.error ? { state: "failed", done: r.done, error: errorText(r.error) } : { state: "done", done: r.done });
  } catch (e) {
    outcome(p.id, { state: "failed", error: errorText(e) });
  } finally {
    useTools.getState().set({ ftp: null });
  }
}
