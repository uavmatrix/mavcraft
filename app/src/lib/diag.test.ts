import { describe, expect, it } from "vitest";
import { reasonText, scrubText } from "./diag";

describe("scrubText", () => {
  it("removes passwords from URLs", () => {
    expect(scrubText("rtsp://admin:hunter2@10.0.0.5:554/live")).toBe("rtsp://admin:(removed)@10.0.0.5:554/live");
    expect(scrubText("udp://0.0.0.0:5600")).toBe("udp://0.0.0.0:5600");
    expect(scrubText("a http://u:p@x b https://c:d@y")).toBe("a http://u:(removed)@x b https://c:(removed)@y");
  });

  it("removes password= and token: values, whole words only", () => {
    expect(scrubText("password=s3cret&mount=X")).toBe("password=(removed)&mount=X");
    expect(scrubText("token: abc def")).toBe("token: (removed) def");
    expect(scrubText("tokens=3")).toBe("tokens=3");
  });
});

describe("reasonText", () => {
  it("says what the core refused", () => {
    expect(reasonText({ code: "no_vehicle", detail: null })).toBe('{"code":"no_vehicle","detail":null}');
    expect(reasonText(new Error("boom"))).toBe("boom");
    expect(reasonText("plain")).toBe("plain");
    expect(reasonText(undefined)).toBe("undefined");
  });
  it("leaves no secret in it", () => {
    expect(scrubText(reasonText({ code: "x", password: "hunter2", url: "rtsp://a:b@h/s" }))).toBe('{"code":"x","password":"(removed)","url":"rtsp://a:(removed)@h/s"}');
    // Quotes, spaces and backslashes in it, and a text cut off in the middle.
    expect(scrubText(JSON.stringify({ password: 'pre"suffix se\\cret', n: 1 }))).toBe('{"password":"(removed)","n":1}');
    expect(scrubText('{"token": "abc def')).toBe('{"token": "(removed)"');
  });
});
