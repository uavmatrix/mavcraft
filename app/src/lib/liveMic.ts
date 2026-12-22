// The sound of a USB capture device for the live stream. The device is opened
// by the web engine, so its sound doesn't pass through the core like a
// network camera's: it is read here and handed over as samples.
import { parseCapture, resolveDevice } from "./capture";
import { audioContext, micOf } from "./videoAudio";

/** One block of sound for `live_push`: kind 5, channels, rate (u32 LE), interleaved 16-bit samples. */
export function wirePcm(rate: number, chans: Float32Array[]): Uint8Array {
  const n = chans[0]?.length ?? 0;
  const b = new Uint8Array(6 + n * chans.length * 2);
  const v = new DataView(b.buffer);
  b[0] = 5;
  b[1] = chans.length;
  v.setUint32(2, Math.round(rate), true);
  let at = 6;
  for (let i = 0; i < n; i++)
    for (const c of chans) {
      v.setInt16(at, Math.max(-32768, Math.min(32767, Math.round(c[i] * 32768))), true);
      at += 2;
    }
  return b;
}

const RETRY_MS = 5000;

/** Send the sound of capture device `url` to `push` until the returned
 * function is called. A device that is missing or unplugged is tried again. */
export function sendMic(url: string, push: (b: Uint8Array) => Promise<unknown>): () => void {
  const spec = parseCapture(url);
  const ctx = audioContext();
  if (!spec || !ctx) return () => {};
  let alive = true;
  let close = () => {};
  let retry: ReturnType<typeof setTimeout> | undefined;
  const again = () => {
    close();
    clearTimeout(retry);
    if (alive) retry = setTimeout(() => void open(), RETRY_MS);
  };
  const open = async () => {
    try {
      const cam = await resolveDevice(spec);
      const id = cam && (await micOf(cam));
      if (!id) return again();
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: id }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const stop = () => mic.getTracks().forEach((tr) => tr.stop());
      if (!alive) return stop();
      const src = ctx.createMediaStreamSource(mic);
      // An AudioWorklet needs a file of its own; this small job doesn't.
      const node = ctx.createScriptProcessor(2048, 2, 2);
      let waiting = 0;
      node.onaudioprocess = (e) => {
        // Never queue up: a busy moment loses a little sound.
        if (!alive || waiting > 8) return;
        waiting++;
        void push(wirePcm(ctx.sampleRate, [e.inputBuffer.getChannelData(0), e.inputBuffer.getChannelData(1)]))
          .catch(() => {})
          .finally(() => waiting--);
      };
      src.connect(node);
      // It runs only while connected; what it plays is silence.
      node.connect(ctx.destination);
      close = () => {
        close = () => {};
        node.onaudioprocess = null;
        src.disconnect();
        node.disconnect();
        stop();
      };
      mic.getAudioTracks()[0]?.addEventListener("ended", again);
    } catch {
      again();
    }
  };
  void open();
  return () => {
    alive = false;
    clearTimeout(retry);
    close();
  };
}
