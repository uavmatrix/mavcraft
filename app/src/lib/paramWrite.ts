// Writing the picked rows of a parameter file to one vehicle.
import { core } from "./core";
import { shownSysid } from "./fleet";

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
 * when the operator pressed Write. Once another vehicle is shown the rest is
 * not sent and counts as failed: the page that started the batch is gone by
 * then, and its values are for the first vehicle.
 */
export async function writeFileValues(
  list: FileWrite[],
  target: number | null,
  opts: { valid: (w: FileWrite) => boolean; stopped: () => boolean; onProgress: (done: number) => void },
): Promise<FileWriteResult> {
  const ok: string[] = [];
  const failed: string[] = [];
  for (const w of list) {
    if (opts.stopped()) break;
    if (shownSysid() !== target || !opts.valid(w)) {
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
