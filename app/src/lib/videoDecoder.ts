// How the decoder a stream really uses is put into words, for the Video
// drawer's Decoding section and the stream stats card.
import type { TFunction } from "i18next";
import { hardwareDecoderLabel, type DecoderInUse } from "./videoSink";

/** "Hardware · Direct3D 11 (NVIDIA GeForce RTX 3060)", "Software", or "Automatic" where the web engine chose. */
export function decoderInUseLabel(d: DecoderInUse, t: TFunction): string {
  if (d.hardware === null) return t("video.decoder.auto");
  return d.hardware ? t("video.inUseHardware", { name: hardwareDecoderLabel() }) : t("video.inUseSoftware");
}

/** Why a stream isn't on the decoder its setting suggests, or null when that is plain. */
export function decoderInUseWhy(d: DecoderInUse, t: TFunction): string | null {
  if (d.why === "auto" || d.why === "setting") return null;
  return t(`video.inUseWhy.${d.why}`, { codec: d.codec });
}
