// Writing the picked rows of a parameter file to one vehicle.
import { core } from "./core";
import { shownSysid } from "./fleet";
import { vehicleSwitches } from "./store";

export interface FileWrite {
  name: string;
  value: number;
}

export interface FileWriteResult {
  ok: string[];
  /** Refused, out of range, or left out because another vehicle became active. */
  failed: string[];
}

/**
 * Write a parameter file's values one by one to `target`, the vehicle shown
 * when the operator pressed Write; `opts.switches` is `vehicleSwitches.n` from
 * that moment. Once another vehicle has been shown the rest is not sent and
 * counts as failed, also when the first one is back: the page that started the
 * batch, with its Stop button, is gone by then.
 */
export async function writeFileValues(
  list: FileWrite[],
  target: number | null,
  opts: { switches: number; valid: (w: FileWrite) => boolean; stopped: () => boolean; onProgress: (done: number) => void },
): Promise<FileWriteResult> {
  const ok: string[] = [];
  const failed: string[] = [];
  for (const w of list) {
    if (opts.stopped()) break;
    if (shownSysid() !== target || vehicleSwitches.n !== opts.switches || !opts.valid(w)) {
      failed.push(w.name);
    } else {
      try {
        await core.setParam(w.name, w.value, target);
        ok.push(w.name);
      } catch {
        failed.push(w.name);
      }
    }
    opts.onProgress(ok.length + failed.length);
  }
  return { ok, failed };
}
