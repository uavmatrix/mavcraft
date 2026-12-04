import { describe, expect, it } from "vitest";
import { frac, fmtBytes, joinPath, parentPath } from "./tools";

describe("tools", () => {
  it("formats byte counts", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtBytes(1023)).toBe("1023 B");
    expect(fmtBytes(1536)).toBe("1.5 KB");
    expect(fmtBytes(10 * 1024)).toBe("10 KB");
    expect(fmtBytes(1024 * 1024)).toBe("1.0 MB");
    expect(fmtBytes(3 * 1024 ** 3)).toBe("3.0 GB");
  });
  it("joins FTP paths without doubling slashes", () => {
    expect(joinPath("/", "APM")).toBe("/APM");
    expect(joinPath("", "APM")).toBe("/APM");
    expect(joinPath("/APM", "LOGS")).toBe("/APM/LOGS");
    expect(joinPath("/APM/", "LOGS")).toBe("/APM/LOGS");
    expect(joinPath("/", "@SYS")).toBe("@SYS");
    expect(joinPath("@SYS", "uarts.txt")).toBe("@SYS/uarts.txt");
  });
  it("finds the parent of an FTP path", () => {
    expect(parentPath("/APM/LOGS")).toBe("/APM");
    expect(parentPath("/APM")).toBe("/");
    expect(parentPath("/")).toBe("/");
    expect(parentPath("/APM/LOGS/")).toBe("/APM");
  });
  it("gives progress as a fraction, clamped and zero when unknown", () => {
    expect(frac({ done: 1, total: 4 })).toBe(0.25);
    expect(frac({ done: 5, total: 4 })).toBe(1);
    expect(frac({ done: 3, total: 0 })).toBe(0);
    expect(frac(null)).toBe(0);
    expect(frac(undefined)).toBe(0);
  });
});
