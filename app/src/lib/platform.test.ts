import { describe, expect, it } from "vitest";
import { blockedByViewOnly, iosDevice, mobileDefaultsSince, phoneSized } from "./platform";

describe("platform", () => {
  it("tells a phone from a tablet by its short side", () => {
    expect(phoneSized(915, 412)).toBe(true);
    expect(phoneSized(1280, 800)).toBe(false);
  });
  it("tells an iPad from a Mac by its touch screen", () => {
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
    expect(iosDevice(mac, 5)).toBe(true);
    expect(iosDevice(mac, 0)).toBe(false);
    expect(iosDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", 5)).toBe(true);
    expect(iosDevice("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36", 5)).toBe(false);
  });
  it("stops presses on action controls only while view only", () => {
    // A stand-in element: inside an action control or not.
    const el = (inAction: boolean) => ({ closest: (sel: string) => (sel === "[data-action]" && inAction ? {} : null) }) as unknown as Element;
    expect(blockedByViewOnly(el(true), true)).toBe(true);
    expect(blockedByViewOnly(el(true), false)).toBe(false);
    expect(blockedByViewOnly(el(false), true)).toBe(false);
    expect(blockedByViewOnly(null, true)).toBe(false);
  });
  it("applies each phone default once", () => {
    expect(mobileDefaultsSince(0)).toEqual({ teleStrip: false, mainPanel: null });
    expect(mobileDefaultsSince(1)).toEqual({ mainPanel: null });
    expect(mobileDefaultsSince(2)).toEqual({});
  });
});
