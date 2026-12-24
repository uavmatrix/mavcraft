import { beforeEach, expect, it, vi } from "vitest";

const scan = vi.fn(async (_: unknown) => ({ content: "not a drone" }));
vi.mock("@tauri-apps/plugin-barcode-scanner", () => ({
  Format: { QRCode: "QR_CODE" },
  requestPermissions: async () => "granted",
  scan,
}));
const { qrCamera, scanDroneQr } = await import("./qrScan");

const android = (camera: string) => vi.stubGlobal("window", { MavCraftScreen: { cutout: () => "", qrCamera: () => camera } });
beforeEach(() => {
  scan.mockClear();
  vi.unstubAllGlobals();
});

it("scans with the front camera when there is no other", async () => {
  android("front");
  expect(await scanDroneQr()).toBe("notDrone");
  expect(scan).toHaveBeenCalledWith(expect.objectContaining({ cameraDirection: "front" }));
});

it("never opens the scanner on a device without a camera", async () => {
  android("");
  expect(qrCamera()).toBeNull();
  expect(await scanDroneQr()).toBe("cancelled");
  expect(scan).not.toHaveBeenCalled();
});

it("uses the back camera on an iPhone, which has no MavCraftScreen", () => {
  vi.stubGlobal("window", {});
  expect(qrCamera()).toBe("back");
});
