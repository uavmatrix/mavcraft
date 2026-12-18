import { describe, expect, it } from "vitest";
import { popOutTarget } from "./popOutHidden";
import { pageOfLabel, pageTitle, pageWindowLabel, parsePageKey, telemetryPoppedOut, TELEMETRY_PAGE } from "./pageWindows";

describe("popOutTarget", () => {
  it("opens the main panel with its video, or the HUD alone without video", () => {
    expect(popOutTarget("mainPanel", true)).toEqual({ kind: "mainPanel" });
    expect(popOutTarget("mainPanel", false)).toEqual({ kind: "hud" });
    expect(popOutTarget("hudPanel", true)).toEqual({ kind: "hud" });
  });
  it("opens telemetry and the fleet as page windows, cameras as their stream", () => {
    expect(popOutTarget("telemetry", true)).toEqual({ kind: "page", key: "telemetry" });
    expect(popOutTarget("fleetPanel", false)).toEqual({ kind: "page", key: "fleet" });
    expect(popOutTarget("rtsp://10.0.0.2:8554/cam2", true)).toEqual({ kind: "video", url: "rtsp://10.0.0.2:8554/cam2" });
  });
});

describe("telemetry page window", () => {
  it("is a page with its own window label", () => {
    expect(parsePageKey(TELEMETRY_PAGE)).toEqual({ view: "telemetry" });
    expect(pageOfLabel(pageWindowLabel(TELEMETRY_PAGE))).toBe(TELEMETRY_PAGE);
    expect(pageTitle({ view: "telemetry" })).toBe("Telemetry");
    expect(telemetryPoppedOut(["fleet", "telemetry"])).toBe(true);
    expect(telemetryPoppedOut(["fleet"])).toBe(false);
  });
});
