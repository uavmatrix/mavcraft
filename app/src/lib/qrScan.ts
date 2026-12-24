// Phone/tablet: scan a drone's QR code (UAVcast Remote Access page) with the
// camera, through Tauri's barcode scanner plugin. Desktop has no scanner.
import { Format, requestPermissions, scan } from "@tauri-apps/plugin-barcode-scanner";
import { parseConnectQr } from "./uavlink";

export type ScanResult = { id: string; name: string } | "cancelled" | "denied" | "notDrone";

/**
 * The camera that scans, or null on a device without one: the scanner would open there and
 * never answer. Every iPhone and iPad has a back camera, so only Android is asked.
 */
export function qrCamera(): "back" | "front" | null {
  const c = window.MavCraftScreen ? window.MavCraftScreen.qrCamera() : "back";
  return c === "back" || c === "front" ? c : null;
}

/** Open the camera and read one QR code. */
export async function scanDroneQr(): Promise<ScanResult> {
  const cameraDirection = qrCamera();
  if (!cameraDirection) return "cancelled";
  const perm = await requestPermissions().catch(() => "denied");
  if (perm !== "granted") return "denied";
  let content: string;
  try {
    content = (await scan({ windowed: false, cameraDirection, formats: [Format.QRCode] })).content;
  } catch {
    return "cancelled";
  }
  return parseConnectQr(content) ?? "notDrone";
}
