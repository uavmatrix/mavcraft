import { describe, expect, it } from "vitest";
import { alaw, canHaveSound, LEAD_S, MAX_QUEUE_S, micOf, NO_SOUND_INFO, publishSound, slot, soundStatus, ulaw } from "./videoAudio";

describe("G.711", () => {
  it("decodes µ-law", () => {
    expect(ulaw(0xff)).toBe(0);
    expect(ulaw(0x7f)).toBe(0);
    expect(ulaw(0x80)).toBeCloseTo(32124 / 32768);
    expect(ulaw(0x00)).toBeCloseTo(-32124 / 32768);
  });
  it("decodes A-law", () => {
    expect(alaw(0xd5)).toBeCloseTo(8 / 32768);
    expect(alaw(0x55)).toBeCloseTo(-8 / 32768);
    expect(alaw(0xaa)).toBeCloseTo(32256 / 32768);
    expect(alaw(0x2a)).toBeCloseTo(-32256 / 32768);
  });
});

describe("slot", () => {
  it("starts a little ahead when the speaker ran dry", () => {
    expect(slot(0, 10, 0.02)).toBeCloseTo(10 + LEAD_S);
    expect(slot(9.5, 10, 0.02)).toBeCloseTo(10 + LEAD_S);
  });
  it("queues right after what is playing", () => {
    expect(slot(10.1, 10, 0.02)).toBe(10.1);
  });
  it("drops sound past the longest queue", () => {
    expect(slot(10 + MAX_QUEUE_S, 10, 0.02)).toBeNull();
  });
});

describe("soundStatus", () => {
  it("records what the core says about a stream's sound", () => {
    expect(soundStatus(NO_SOUND_INFO, "audio.available", "opus").available).toBe(true);
    expect(soundStatus(NO_SOUND_INFO, "audio.none", "g726-32")).toMatchObject({ available: false, detail: "g726-32" });
    expect(soundStatus(NO_SOUND_INFO, "audio.portBusy", "5602: in use")).toMatchObject({ failed: true });
    // The port came free later: no longer "can't play".
    expect(soundStatus(soundStatus(NO_SOUND_INFO, "audio.portBusy", "5602: in use"), "audio.listening")).toMatchObject({ failed: false, detail: null });
    // Listening with nothing to clear changes nothing (an RTSP codec detail stays).
    const ok = { available: true, state: "playing", detail: "opus" } as const;
    expect(soundStatus(ok, "audio.listening")).toBe(ok);
    expect(soundStatus(NO_SOUND_INFO, "audio.other")).toBe(NO_SOUND_INFO);
  });
});

it("offers sound for streams that can carry it", () => {
  expect(canHaveSound("udp://0.0.0.0:5600")).toBe(true);
  expect(canHaveSound("rtsp://10.0.0.2:8554/cam")).toBe(true);
  expect(canHaveSound("capture:abc")).toBe(true);
  expect(canHaveSound("http://10.0.0.2/mjpeg")).toBe(false);
  expect(canHaveSound("demo:1")).toBe(false);
});

it("publishes and clears a view's sound info", () => {
  let all: Record<string, ReturnType<typeof soundStatus>> = { other: NO_SOUND_INFO };
  const set = (m: { videoSound: typeof all }) => (all = m.videoSound);
  publishSound("udp://0.0.0.0:5600", { available: true, state: "playing" }, set, all);
  expect(Object.keys(all).sort()).toEqual(["other", "udp://0.0.0.0:5600"]);
  publishSound("udp://0.0.0.0:5600", null, set, all);
  expect(Object.keys(all)).toEqual(["other"]);
});

describe("a capture device's microphone", () => {
  const dev = (kind: MediaDeviceKind, deviceId: string, groupId: string) => ({ kind, deviceId, groupId, label: "" }) as MediaDeviceInfo;
  // The engine hides microphone ids and groups until a microphone may be used.
  const fake = () => {
    let micAllowed = false;
    const asked: MediaStreamConstraints[] = [];
    return {
      asked,
      enumerateDevices: async () => [
        dev("videoinput", "cam1", "g1"),
        dev("videoinput", "cam2", "g2"),
        micAllowed ? dev("audioinput", "mic0", "g0") : dev("audioinput", "", ""),
        micAllowed ? dev("audioinput", "mic1", "g1") : dev("audioinput", "", ""),
      ],
      getUserMedia: async (c?: MediaStreamConstraints) => {
        asked.push(c ?? {});
        micAllowed = true;
        return { getTracks: () => [{ stop() {} }] } as unknown as MediaStream;
      },
    };
  };

  it("asks for microphone use first, then finds the one in the camera's group", async () => {
    const md = fake();
    expect(await micOf("cam1", md)).toBe("mic1");
    expect(md.asked).toEqual([{ audio: true }]);
  });

  it("finds none for a camera without one, and asks nothing for an unknown camera", async () => {
    expect(await micOf("cam2", fake())).toBeNull();
    const md = fake();
    expect(await micOf("nope", md)).toBeNull();
    expect(md.asked).toEqual([]);
  });
});
