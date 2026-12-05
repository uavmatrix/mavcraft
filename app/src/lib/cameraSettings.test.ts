import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { CameraSetting, CameraStorage } from "./core";
import { fmtSize, formatStorage, optionIndex, sameValue, setSetting, showValue, snap, usedShare } from "./cameraSettings";
import { answer, useConfirm } from "./safety";
import { useApp } from "./store";

const setting = (over: Partial<CameraSetting> = {}): CameraSetting => ({
  name: "CAM_SHUTTERSPD",
  label: "Shutter speed",
  control: "select",
  value: 0.004,
  options: [
    { label: "1/125", value: 0.008 },
    { label: "1/250", value: 0.004 },
  ],
  min: null,
  max: null,
  step: null,
  decimals: null,
  readonly: false,
  ...over,
});

const card: CameraStorage = { id: 1, name: "SD card", kind: "microsd", status: "ready", total: 61035, used: 1234, available: 59801 };
const part = { comp: 100, device: 0 };

beforeEach(() => {
  invoke.mockClear();
  useConfirm.setState({ pending: null });
  useApp.setState({ toasts: [], t: null } as never);
});

describe("camera settings helpers", () => {
  it("matches values the way the camera does", () => {
    expect(sameValue(0.004, 0.004000000189989805)).toBe(true);
    expect(sameValue(0.004, 0.008)).toBe(false);
    expect(sameValue("H.264", "H.264")).toBe(true);
    expect(sameValue(1, "1")).toBe(false);
    expect(sameValue(null, 0)).toBe(false);
    expect(optionIndex(setting({ value: 0.0040000001 }))).toBe(1);
    expect(optionIndex(setting({ value: 1 }))).toBe(-1);
  });

  it("shows choices by label and numbers with their decimals", () => {
    expect(showValue(setting())).toBe("1/250");
    expect(showValue(setting({ value: null }))).toBe("—");
    const ev = setting({ control: "slider", options: [], min: -3, max: 3, step: 0.5, decimals: 1, value: 1.5 });
    expect(showValue(ev)).toBe("+1.5");
    expect(showValue(ev, -0.5)).toBe("-0.5");
    expect(showValue(setting({ control: "number", options: [], value: 5500 }))).toBe("5500");
    expect(showValue(setting({ control: "text", options: [], value: "Bernt" }))).toBe("Bernt");
  });

  it("snaps sliders to their step and limits", () => {
    const s = { min: -3, max: 3, step: 0.5 };
    expect(snap(0.74, s)).toBe(0.5);
    expect(snap(0.76, s)).toBe(1);
    expect(snap(9, s)).toBe(3);
    expect(snap(-9, s)).toBe(-3);
    expect(snap(3150, { min: 2500, max: 9000, step: 100 })).toBe(3200);
    expect(snap(0.1 + 0.2, { min: null, max: null, step: 0.1 })).toBe(0.3);
  });

  it("formats storage sizes", () => {
    expect(fmtSize(512)).toBe("512 MB");
    expect(fmtSize(59801)).toBe("58.4 GB");
    expect(fmtSize(250 * 1024)).toBe("250 GB");
    expect(fmtSize(3 * 1024 * 1024)).toBe("3.0 TB");
    expect(fmtSize(NaN)).toBe("—");
    expect(usedShare(card)).toBeCloseTo(0.0202, 3);
    expect(usedShare({ ...card, total: 0 })).toBe(0);
  });
});

describe("camera settings commands", () => {
  it("writes a setting straight away, also while armed", async () => {
    useApp.setState({ t: { armed: true } } as never);
    invoke.mockResolvedValueOnce(1600);
    expect(await setSetting(part, "CAM_ISO", 1600)).toBe(true);
    expect(invoke).toHaveBeenCalledWith("camera_set", { part, name: "CAM_ISO", value: 1600 });
    expect(useConfirm.getState().pending).toBeNull();
  });

  it("turns a refusal into a toast", async () => {
    invoke.mockRejectedValueOnce("vehicle rejected the request: CAM_ISO: the camera refused");
    expect(await setSetting(part, "CAM_ISO", 1600)).toBe(false);
    expect(useApp.getState().toasts.length).toBe(1);
  });

  it("asks before erasing a card, and erases only on yes", async () => {
    const no = formatStorage(part, card, "SD card");
    expect(useConfirm.getState().pending?.key).toBe("formatStorage");
    expect(useConfirm.getState().pending?.danger).toBe(true);
    answer(false);
    expect(await no).toBe(false);
    expect(invoke).not.toHaveBeenCalled();

    const yes = formatStorage(part, card, "SD card");
    answer(true);
    expect(await yes).toBe(true);
    expect(invoke).toHaveBeenCalledWith("camera_format", { part, storage: 1 });
  });
});
