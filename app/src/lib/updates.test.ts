import { beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  updateCheck: vi.fn(),
  updateDownload: vi.fn(),
  updateInstallNow: vi.fn(),
  updateSupported: vi.fn(),
}));
vi.mock("./core", () => ({ core, inTauri: false }));
vi.mock("./actions", () => ({ errorText: (e: unknown) => String((e as { code?: string }).code ?? e) }));

import { checkForUpdate, downloadUpdate, installUpdateNow, shouldCheck, useUpdates } from "./updates";

const info = { version: "0.2.0", current: "0.1.0", notes: "Faster HUD", date: null };

beforeEach(() => {
  vi.resetAllMocks();
  useUpdates.setState({ supported: true, phase: "idle", info: null, progress: null, error: null, checkedAt: null });
});

describe("updates", () => {
  it("finds an update without downloading it", async () => {
    core.updateCheck.mockResolvedValue(info);
    await checkForUpdate();
    expect(useUpdates.getState().phase).toBe("available");
    expect(core.updateDownload).not.toHaveBeenCalled();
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
});
