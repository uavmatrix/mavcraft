import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { csvCell, fileStamp, messagesCsv, messagesText, parentDir } from "./logExport";
import type { LogRow } from "./messageLog";

const at = new Date(2026, 11, 11, 15, 47, 34).getTime();
const row = (text: string, o: Partial<LogRow["item"]> = {}, count = 1): LogRow => ({
  key: text,
  item: { id: 1, severity: 4, text, at, source: "autopilot", sysid: 1, ...o },
  ids: [1],
  count,
  first: at - 10_000,
  last: at,
  every: count > 1 ? 5 : null,
});
const name = (s: number) => `DF${s}`;

describe("log export", () => {
  it("names files by local time", () => {
    expect(fileStamp(at)).toBe("20261211-154734");
  });

  it("remembers the folder of a saved file", () => {
    expect(parentDir("C:\\Users\\a\\Documents\\x.txt")).toBe("C:\\Users\\a\\Documents");
    expect(parentDir("/home/a/x.csv")).toBe("/home/a");
    expect(parentDir("x.csv")).toBeNull();
  });

  it("quotes CSV cells only when needed", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('a, "b"')).toBe('"a, ""b"""');
    expect(csvCell(3)).toBe("3");
  });

  it("writes messages oldest first as CSV with time, source, level, vehicle and text", () => {
    const csv = messagesCsv([row("Newest, with comma", { severity: 2 }, 3), row("Oldest", { sysid: null, source: "app" })], name);
    const lines = csv.trimEnd().split("\r\n");
    expect(lines[0]).toBe("time,first,count,level,severity,source,vehicle,text");
    expect(lines[1]).toBe("2026-12-11 15:47:34,2026-12-11 15:47:24,1,warning,4,app,,Oldest");
    expect(lines[2]).toBe('2026-12-11 15:47:34,2026-12-11 15:47:24,3,critical,2,autopilot,DF1,"Newest, with comma"');
  });

  it("writes messages as readable text", () => {
    const txt = messagesText([row("PreArm: Compass not calibrated", {}, 2)], name);
    expect(txt).toBe("2026-12-11 15:47:34 WARNING  autopilot [DF1] PreArm: Compass not calibrated ×2\n");
  });
});
