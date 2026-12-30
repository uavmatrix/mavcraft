import { beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  updateCheck: vi.fn(),
  updateDownload: vi.fn(),
  updateInstallNow: vi.fn(),
  updateSupported: vi.fn(),
}));
vi.mock("./core", () => ({ core, inTauri: false }));
vi.mock("./actions", () => ({ errorText: (e: unknown) => String((e as { code?: string }).code ?? e) }));

import { useApp } from "./store";
import { checkForUpdate, dismissUpdateNotice, downloadUpdate, installUpdateNow, setUpdateChannel, shouldCheck, updateBlocked, useUpdates } from "./updates";

const info = { version: "0.2.0", current: "0.1.0", notes: "Faster HUD", date: null };

beforeEach(() => {
  vi.resetAllMocks();
  useUpdates.setState({ supported: true, phase: "idle", info: null, progress: null, error: null, checkedAt: null, noticeDismissed: null });
});

describe("updates", () => {
  it("finds an update without downloading it", async () => {
    core.updateCheck.mockResolvedValue(info);
    await checkForUpdate();
    expect(useUpdates.getState().phase).toBe("available");
    expect(core.updateDownload).not.toHaveBeenCalled();
  });

  it("waits while any vehicle of the fleet is armed, not only the one in use", () => {
    const app = { connected: true, t: { armed: false } };
    expect(updateBlocked(app, [{ armed: false }, { armed: false }], false)).toBe(false);
    expect(updateBlocked(app, [{ armed: false }, { armed: true }], false)).toBe(true);
    expect(updateBlocked({ connected: true, t: { armed: true } }, [], false)).toBe(true);
    // A replayed log doesn't block.
    expect(updateBlocked({ connected: true, t: { armed: true } }, [{ armed: true }], true)).toBe(false);
  });

  it("stays quiet when a background check fails", async () => {
    core.updateCheck.mockRejectedValue({ code: "update_check" });
    await checkForUpdate();
    expect(useUpdates.getState()).toMatchObject({ phase: "idle", error: null });
    await checkForUpdate(true);
    expect(useUpdates.getState()).toMatchObject({ phase: "error", error: "update_check" });
  });

  it("does not check over a download in progress", () => {
    expect(shouldCheck("downloading")).toBe(false);
    expect(shouldCheck("ready")).toBe(false);
    expect(shouldCheck("available")).toBe(true);
  });

  it("does nothing in builds without updates", async () => {
    useUpdates.setState({ supported: false });
    await checkForUpdate(true);
    expect(core.updateCheck).not.toHaveBeenCalled();
  });

  it("downloads, then installs only on request", async () => {
    useUpdates.setState({ phase: "available", info });
    core.updateDownload.mockImplementation(async (cb: (p: { done: number; total: number }) => void) => cb({ done: 5, total: 10 }));
    await downloadUpdate();
    expect(useUpdates.getState().phase).toBe("ready");
    expect(core.updateInstallNow).not.toHaveBeenCalled();
  });

  it("keeps the download when the core refuses to install while armed", async () => {
    useUpdates.setState({ phase: "ready", info });
    core.updateInstallNow.mockRejectedValue({ code: "update_armed" });
    await installUpdateNow();
    expect(useUpdates.getState()).toMatchObject({ phase: "ready", error: "update_armed" });
  });

  it("never reports up to date after a failed check", async () => {
    useUpdates.setState({ checkedAt: 123 });
    core.updateCheck.mockRejectedValue({ code: "update_check" });
    await checkForUpdate();
    expect(useUpdates.getState().checkedAt).toBeNull();
  });

  it("drops the old channel's offer and checks the new one", async () => {
    useApp.getState().setSettings({ updateChannel: "beta" });
    useUpdates.setState({ phase: "ready", info: { ...info, version: "0.3.0-beta.1" } });
    core.updateCheck.mockResolvedValue(null);
    await setUpdateChannel("stable");
    expect(core.updateCheck).toHaveBeenCalledWith("stable");
    expect(useUpdates.getState()).toMatchObject({ phase: "idle", info: null });
  });

  it("ignores a download that finishes after a channel switch", async () => {
    useApp.getState().setSettings({ updateChannel: "beta" });
    useUpdates.setState({ phase: "available", info });
    let finish: () => void = () => {};
    core.updateDownload.mockImplementation(() => new Promise<void>((r) => (finish = r)));
    core.updateCheck.mockResolvedValue(null);
    const dl = downloadUpdate();
    await setUpdateChannel("stable");
    finish();
    await dl;
    expect(useUpdates.getState().phase).toBe("idle");
  });

  it("remembers a closed notice for that version only", async () => {
    core.updateCheck.mockResolvedValue(info);
    await checkForUpdate();
    dismissUpdateNotice();
    expect(useUpdates.getState().noticeDismissed).toBe("0.2.0");
    core.updateCheck.mockResolvedValue({ ...info, version: "0.3.0" });
    await checkForUpdate();
    expect(useUpdates.getState().info?.version).not.toBe(useUpdates.getState().noticeDismissed);
  });
});
