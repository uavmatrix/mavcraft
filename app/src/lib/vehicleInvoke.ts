// Every call into the Tauri shell goes through here. A command that changes a
// vehicle from Setup, Parameters or Tools (lib/boundCommands.ts) says which
// drone it is for: the one this window shows, or the one the caller pinned
// (`expect` in the arguments, for a batch that must stay on the drone it
// started on). The core refuses it, sending nothing, when another drone is
// active by the time it goes out.
import { invoke as tauriInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { BOUND_COMMANDS } from "./boundCommands";
import { shownVehicle } from "./shownVehicle";

export function invoke<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  if (BOUND_COMMANDS.has(cmd)) {
    const a = (args ?? {}) as Record<string, unknown>;
    args = { ...a, expect: a.expect ?? shownVehicle() };
  }
  // Passed on exactly as given (no trailing undefined), like a direct call.
  return options === undefined ? (args === undefined ? tauriInvoke<T>(cmd) : tauriInvoke<T>(cmd, args)) : tauriInvoke<T>(cmd, args, options);
}
