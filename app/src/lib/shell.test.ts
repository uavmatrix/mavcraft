import { describe, expect, it } from "vitest";
import { deviceLabel, lineEnd, lineText, pushHistory, runs, Screen, suggest, HISTORY_MAX, PX4_COMMANDS } from "./shell";

const text = (s: Screen) => s.lines.map(lineText);

describe("Screen", () => {
  it("prints lines with CR/LF and keeps a prompt line open", () => {
    const s = new Screen();
    s.text("nsh> ver\r\nHW arch: X\r\nnsh> ");
    expect(text(s)).toEqual(["nsh> ver", "HW arch: X", "nsh>"]);
  });

  it("decodes UTF-8 split across packets", () => {
    const s = new Screen();
    const b = new TextEncoder().encode("temp 25°C");
    s.write(b.slice(0, 8));
    s.write(b.slice(8));
    expect(text(s)).toEqual(["temp 25°C"]);
  });

  it("handles backspace, tab and carriage return overwrite", () => {
    const s = new Screen();
    s.text("abc\b\bX\tY\rZ");
    expect(text(s)).toEqual(["ZXc     Y"]);
  });

  it("colours SGR runs and resets", () => {
    const s = new Screen();
    s.text("\x1b[31mERROR\x1b[0m ok \x1b[1;32mgood\x1b[m");
    const r = runs(s.lines[0]);
    expect(r.map((x) => [x.text, x.colour, x.bold])).toEqual([
      ["ERROR", "bad", false],
      [" ok ", "", false],
      ["good", "ok", true],
    ]);
  });

  it("redraws `top` in place below the scrollback", () => {
    const s = new Screen();
    s.text("nsh> top\r\n");
    s.text("\x1b[2J\x1b[HPID A\r\n 1 x\r\n");
    s.text("\x1b[H\x1b[KPID B\r\n 2 y\x1b[J");
    expect(text(s)).toEqual(["nsh> top", "PID B", " 2 y"]);
  });

  it("clears to end of line", () => {
    const s = new Screen();
    s.text("hello world\r\x1b[5C\x1b[K");
    expect(text(s)).toEqual(["hello"]);
  });

  it("drops the oldest lines past its cap", () => {
    const s = new Screen(100);
    for (let i = 0; i < 250; i++) s.text(`line ${i}\r\n`);
    expect(s.lines.length).toBeLessThanOrEqual(100);
    expect(lineText(s.lines[s.lines.length - 2])).toBe("line 249");
    s.text("tail");
    expect(lineText(s.lines[s.lines.length - 1])).toBe("tail");
  });

  it("bumps a line's rev only when it changes", () => {
    const s = new Screen();
    s.text("a\r\n");
    const first = s.lines[0];
    const rev = first.rev;
    s.text("b");
    expect(s.lines[0].rev).toBe(rev);
    expect(s.lines[0]).toBe(first);
  });

  it("copies everything as plain text", () => {
    const s = new Screen();
    s.text("\x1b[32mone\x1b[0m\r\ntwo\r\n");
    expect(s.plain()).toBe("one\ntwo\n");
  });
});

describe("history", () => {
  it("moves a repeated line to the end and skips blanks", () => {
    let h: string[] = [];
    for (const l of ["ver", "top", "ver", "  ", "dmesg"]) h = pushHistory(h, l);
    expect(h).toEqual(["top", "ver", "dmesg"]);
  });

  it("is capped", () => {
    let h: string[] = [];
    for (let i = 0; i < HISTORY_MAX + 20; i++) h = pushHistory(h, `c${i}`);
    expect(h.length).toBe(HISTORY_MAX);
    expect(h[h.length - 1]).toBe(`c${HISTORY_MAX + 19}`);
  });
});

describe("suggest", () => {
  const history = ["listener sensor_combined", "ver all", "listener vehicle_status -n 1"];

  it("offers newest history first, then commands", () => {
    expect(suggest("li", history, PX4_COMMANDS)).toEqual([
      { text: "listener vehicle_status -n 1", from: "history" },
      { text: "listener sensor_combined", from: "history" },
      { text: "listener", from: "command" },
    ]);
  });

  it("offers nothing for an empty field or an exact match", () => {
    expect(suggest("", history, PX4_COMMANDS)).toEqual([]);
    expect(suggest("ver all", history, PX4_COMMANDS)).toEqual([]);
  });

  it("stops offering commands after the first word", () => {
    expect(suggest("ver ", history, PX4_COMMANDS)).toEqual([{ text: "ver all", from: "history" }]);
  });
});

describe("devices", () => {
  it("labels and line endings", () => {
    expect(deviceLabel({ kind: "shell" })).toBe("NSH");
    expect(deviceLabel({ kind: "serial", n: 4 })).toBe("SERIAL4");
    expect(lineEnd({ kind: "shell" })).toBe("\n");
    expect(lineEnd({ kind: "gps1" })).toBe("\r\n");
  });
});
