import { describe, expect, it } from "vitest";
import { senderWarning, warningKey } from "./videoSenders";

const two = { port: 5600, shown: "10.144.150.100", sources: ["10.144.150.100", "172.25.30.89"] };
const url = "udp://0.0.0.0:5600";

describe("sender warning", () => {
  it("warns about a stream with two senders", () => {
    expect(senderWarning({ [url]: two }, new Set(), false)).toEqual({ url, senders: two });
  });
  it("stays away once closed, or after Do not show again", () => {
    expect(senderWarning({ [url]: two }, new Set([warningKey(url, two)]), false)).toBeNull();
    expect(senderWarning({ [url]: two }, new Set(), true)).toBeNull();
  });
  it("says nothing for one sender", () => {
    expect(senderWarning({ [url]: { ...two, sources: ["10.144.150.100"] } }, new Set(), false)).toBeNull();
  });
});
