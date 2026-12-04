import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, isCoreError: (e: unknown) => typeof e === "object" && e !== null && "code" in e, onCoreEvent: vi.fn(), subscribeTelemetry: vi.fn() }));

import { errorText, ftpErrorText } from "./actions";

describe("MAVFTP errors", () => {
  it("explains a missing SD card instead of showing errno 28", () => {
    expect(ftpErrorText("ftp errno 28")).toMatch(/no SD card/);
    expect(errorText({ code: "rejected", detail: "ftp errno 28" })).toMatch(/no SD card/);
  });
  it("names NAK codes and unknown errno values in plain words", () => {
    expect(ftpErrorText("ftp file_not_found")).toMatch(/does not exist/);
    expect(ftpErrorText("ftp errno 77")).toMatch(/error 77/);
    expect(ftpErrorText("something else")).toBeNull();
    expect(errorText({ code: "timeout", detail: "file transfer" })).toMatch(/did not answer/);
  });
});
