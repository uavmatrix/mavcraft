import { describe, expect, it } from "vitest";
import { baseName, openedKind, pickOpened } from "./openedFiles";
import { desktopOs } from "../components/FileTypesSection";

describe("opened files", () => {
  it("knows logs and missions by extension", () => {
    expect(openedKind("C:\\Users\\a\\Documents\\2026-12-06 12-42-17.tlog")).toBe("log");
    expect(openedKind("/home/a/00000042.BIN")).toBe("log");
    expect(openedKind("flight.ulg")).toBe("log");
    expect(openedKind("survey.plan")).toBe("mission");
    expect(openedKind("route.Waypoints")).toBe("mission");
    expect(openedKind("notes.txt")).toBeNull();
    expect(openedKind(".tlog")).toBeNull();
    expect(openedKind("C:\\dir.tlog\\file")).toBeNull();
  });

  it("opens the last log and the last mission of a batch", () => {
    expect(pickOpened(["a.tlog", "b.plan", "c.bin", "x.txt"])).toEqual({ log: "c.bin", mission: "b.plan" });
    expect(pickOpened(["x.txt"])).toEqual({ log: null, mission: null });
  });

  it("names files on any platform", () => {
    expect(baseName("C:\\logs\\a.tlog")).toBe("a.tlog");
    expect(baseName("/logs/a.tlog")).toBe("a.tlog");
  });

  it("tells the desktop OS from the user agent", () => {
    expect(desktopOs("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")).toBe("windows");
    expect(desktopOs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15")).toBe("mac");
    expect(desktopOs("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15")).toBe("linux");
  });
});
