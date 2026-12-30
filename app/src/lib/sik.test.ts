import { afterEach, describe, expect, it, vi } from "vitest";
import { dbm, defaultRadioPort, DEMO_PORT, differing, emptyDraft, formatValue, groundOnBoth, HISTORY, keepRadios, linkFields, openRadios, perRadioFields, reportFor, type RadioStatus, plan, pushSample, serialBaud, shown, sik, sikPageShown, useSik, validKey, warnings, canFlash, type Radios, type Spec } from "./sik";

const base: Record<string, number> = { FORMAT: 25, SERIAL_SPEED: 57, AIR_SPEED: 64, NETID: 25, TXPOWER: 20, ECC: 0, MAVLINK: 1, OPPRESEND: 0, MIN_FREQ: 915000, MAX_FREQ: 928000, NUM_CHANNELS: 50, DUTY_CYCLE: 100, LBT_RSSI: 0, MANCHESTER: 0, RTSCTS: 0, MAX_WINDOW: 131 };
const regs = (o: Record<string, number> = {}) => Object.entries({ ...base, ...o }).map(([name, value], index) => ({ bank: "S", index, name, value }));
const n = (min: number, max: number, mustMatch: boolean): Spec => ({ kind: "number", min, max, mustMatch, readOnly: false, unit: "" });
const specs: Record<string, Spec> = {
  FORMAT: { ...n(0, 255, false), readOnly: true },
  SERIAL_SPEED: { kind: "choice", values: [57, 115], mustMatch: false, readOnly: false, unit: "kbaud" },
  AIR_SPEED: { kind: "choice", values: [64, 128], mustMatch: true, readOnly: false, unit: "kbps" },
  NETID: n(0, 65535, true),
  TXPOWER: n(0, 30, false),
  ECC: { kind: "bool", mustMatch: true, readOnly: false, unit: "" },
  MAVLINK: { kind: "choice", values: [0, 1, 2], mustMatch: false, readOnly: false, unit: "" },
  MIN_FREQ: n(400000, 960000, true),
  MAX_FREQ: n(400000, 960000, true),
  NUM_CHANNELS: n(1, 50, true),
  MAX_WINDOW: n(20, 400, true),
  MANCHESTER: { kind: "bool", mustMatch: true, readOnly: false, unit: "" },
};
const radio = (o?: Record<string, number>) => ({ banner: "SiK 2.0 on HM-TRP", board: 0x4e, band: 0x91, registers: regs(o), hasKey: false });
const radios = (remote: Record<string, number> | null = {}): Radios => ({
  port: "COM7",
  baud: 57600,
  local: radio(),
  remote: remote ? radio(remote) : null,
  paused: null,
  specs,
  localLimits: { maxTxPower: 20, freqKhz: [895000, 935000] },
  remoteLimits: remote ? { maxTxPower: 20, freqKhz: [895000, 935000] } : null,
});

describe("sik page logic", () => {
  it("splits link and per-radio settings", () => {
    const r = radios();
    expect(linkFields(r)).toEqual(["NETID", "AIR_SPEED", "MIN_FREQ", "MAX_FREQ", "NUM_CHANNELS", "ECC", "MAX_WINDOW", "MANCHESTER"]);
    const per = perRadioFields(r);
    expect(per.slice(0, 3)).toEqual(["TXPOWER", "SERIAL_SPEED", "MAVLINK"]);
    expect(per).not.toContain("FORMAT");
    expect(per).not.toContain("NETID");
  });

  it("a link edit goes to both radios, a per-radio edit to one", () => {
    const r = radios();
    const d = { ...emptyDraft(), link: { NETID: 42 }, remote: { TXPOWER: 11 } };
    const { changes, rows } = plan(r, d);
    expect(changes).toEqual({ local: { NETID: 42 }, remote: { NETID: 42, TXPOWER: 11 } });
    expect(rows).toEqual([
      { name: "NETID", side: "both", from: 25, to: 42, fromAir: undefined },
      { name: "TXPOWER", side: "air", from: 20, to: 11 },
    ]);
    expect(shown(r, d, "remote", "NETID")).toBe(42);
    expect(shown(r, d, "local", "TXPOWER")).toBe(20);
  });

  it("edits back to the radio's value are not changes", () => {
    const { rows } = plan(radios(), { ...emptyDraft(), link: { NETID: 25 }, local: { TXPOWER: 20 } });
    expect(rows).toEqual([]);
  });

  it("without the air radio only the ground radio is written", () => {
    const r = radios(null);
    const { changes, rows } = plan(r, { ...emptyDraft(), link: { NETID: 42 } });
    expect(changes).toEqual({ local: { NETID: 42 }, remote: {} });
    expect(rows[0].side).toBe("ground");
    expect(warnings(r, rows)).toContain("groundOnly");
  });

  it("copies the ground radio's per-radio values except the serial speed", () => {
    const r = radios({ TXPOWER: 11, MAVLINK: 0, SERIAL_SPEED: 115 });
    expect(differing(r)).toEqual(["TXPOWER", "SERIAL_SPEED", "MAVLINK"]);
    const d = groundOnBoth(r, emptyDraft());
    expect(d.remote).toEqual({ TXPOWER: 20, MAVLINK: 1 });
  });

  it("warns about range, serial speed and framing", () => {
    const r = radios();
    const { rows } = plan(r, { link: { AIR_SPEED: 128, NUM_CHANNELS: 20 }, local: { TXPOWER: 11 }, remote: { SERIAL_SPEED: 115, MAVLINK: 0 } });
    expect(warnings(r, rows).sort()).toEqual(["airSerial", "airSpeedUp", "rawFraming", "regional", "txDownGround"].sort());
  });

  it("formats values", () => {
    expect(formatValue("MIN_FREQ", 915000).text).toBe("915.000");
    expect(formatValue("SERIAL_SPEED", 57).text).toBe("57600");
    expect(formatValue("AIR_SPEED", 64).text).toBe("64 kbps");
    expect(formatValue("MAVLINK", 0).key).toBe("sik.mavlink.raw");
    expect(formatValue("ENCRYPTION_LEVEL", 1).text).toBe("AES-128");
    // On/off settings read as Off/On, not 0/1 (review list and change summary).
    expect(formatValue("ECC", 1, specs.ECC).key).toBe("sik.on");
    expect(formatValue("MANCHESTER", 0, specs.MANCHESTER).key).toBe("sik.off");
    expect(formatValue("ECC", 1).text).toBe("1");
    expect(serialBaud(115)).toBe(115200);
    expect(Math.round(dbm(190))).toBe(-27);
  });

  it("keeps two minutes of history", () => {
    let h: ReturnType<typeof pushSample> = [];
    const r = { rssi: 190, remrssi: 180, noise: 40, remnoise: 45, packets: 0, rxerrors: 0, fixed: 0, txbuf: null, temperature: null };
    for (let i = 0; i < HISTORY + 10; i++) h = pushSample(h, r, i);
    expect(h.length).toBe(HISTORY);
    expect(h[0].t).toBe(10);
  });

  it("keys and firmware support", () => {
    expect(validKey("00112233445566778899aabbccddeeff")).toBe(true);
    expect(validKey("0011")).toBe(false);
    expect(canFlash(radio())).toBe(true);
    expect(canFlash({ ...radio(), board: 0x99 })).toBe(false);
  });
});

describe("defaultRadioPort", () => {
  const ports = ["/dev/ttyS0", "/dev/ttyUSB0"];
  it("offers the demo radios in Demo mode, not the computer's first serial port", () => {
    expect(defaultRadioPort("", ports, null, true)).toBe(DEMO_PORT);
  });
  it("keeps the port picked last time while it is there", () => {
    expect(defaultRadioPort("/dev/ttyUSB0", ports, null, true)).toBe("/dev/ttyUSB0");
    expect(defaultRadioPort(DEMO_PORT, ports, null, true)).toBe(DEMO_PORT);
    expect(defaultRadioPort(DEMO_PORT, ports, null, false)).toBe("/dev/ttyS0");
    expect(defaultRadioPort("/dev/ttyACM9", ports, null, false)).toBe("/dev/ttyS0");
  });
  it("prefers the vehicle link's port", () => {
    expect(defaultRadioPort("", ports, "/dev/ttyUSB0", true)).toBe("/dev/ttyUSB0");
    expect(defaultRadioPort("", ports, "/dev/ttyUSB0", false)).toBe("/dev/ttyUSB0");
  });
  it("is empty with no ports outside Demo mode", () => {
    expect(defaultRadioPort("", [], null, false)).toBe("");
  });
});

describe("leaving the radio page", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useSik.getState().set({ radios: null, draft: emptyDraft(), busy: null });
  });

  it("closes a session that finished opening after the page was left", async () => {
    const close = vi.spyOn(sik, "close").mockResolvedValue();
    let done: (r: Radios) => void = () => {};
    vi.spyOn(sik, "open").mockReturnValue(new Promise((ok) => (done = ok)));
    const left = sikPageShown();
    const opening = openRadios("COM7", 57600);
    left();
    expect(close).not.toHaveBeenCalled();
    done(radios());
    await opening;
    expect(close).toHaveBeenCalledTimes(1);
    expect(useSik.getState().radios).toBeNull();
  });

  it("keeps the session when the page is shown again before it opened", async () => {
    const close = vi.spyOn(sik, "close").mockResolvedValue();
    vi.spyOn(sik, "open").mockResolvedValue(radios());
    sikPageShown()();
    const left = sikPageShown();
    await openRadios("COM7", 57600);
    expect(useSik.getState().radios?.port).toBe("COM7");
    expect(close).not.toHaveBeenCalled();
    left();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not show a closed session as open when a write ends later", async () => {
    vi.spyOn(sik, "close").mockResolvedValue();
    vi.spyOn(sik, "open").mockResolvedValue(radios());
    const left = sikPageShown();
    await openRadios("COM7", 57600);
    left();
    keepRadios(radios({ TXPOWER: 10 }));
    expect(useSik.getState().radios).toBeNull();
  });
});

it("shows the report of the radio on the link of the drone in use", () => {
  const at = (url: string, rssi: number) => ({ url, rssi }) as RadioStatus;
  const all = [at("udpin:0.0.0.0:14550", 80), at("serial:COM7:57600", 190)];
  expect(reportFor(all, "serial:COM7:57600")?.rssi).toBe(190);
  // No radio on its link: not another drone's numbers.
  expect(reportFor(all, "tcpout:127.0.0.1:5760")).toBeNull();
  // A replayed log's reports come from no link.
  expect(reportFor([at("", 120)], null)?.rssi).toBe(120);
  expect(reportFor([at("", 120)], "replay:flight.tlog")?.rssi).toBe(120);
});
