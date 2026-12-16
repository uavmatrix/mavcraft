// Phone/tablet: scan a drone's QR code (UAVcast Remote Access page) with the
// camera, through Tauri's barcode scanner plugin. Desktop has no scanner.
import { Format, requestPermissions, scan } from "@tauri-apps/plugin-barcode-scanner";
import { parseConnectQr } from "./uavlink";

export type ScanResult = { id: string; name: string } | "cancelled" | "denied" | "notDrone";

/** Open the camera and read one QR code. */
export async function scanDroneQr(): Promise<ScanResult> {
  const perm = await requestPermissions().catch(() => "denied");
  if (perm !== "granted") return "denied";
  let content: string;
  try {
    content = (await scan({ windowed: false, formats: [Format.QRCode] })).content;
  } catch {
    return "cancelled";
  }
  return parseConnectQr(content) ?? "notDrone";
}
