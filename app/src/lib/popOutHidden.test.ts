import { describe, expect, it } from "vitest";
import { popOutTarget } from "./popOutHidden";
import { pageOfLabel, pageTitle, pageWindowLabel, parsePageKey, telemetryPoppedOut, TELEMETRY_PAGE } from "./pageWindows";

describe("popOutTarget", () => {
  it("opens the main panel with its video, or the HUD alone without video", () => {
    expect(popOutTarget("mainPanel", "hud", true)).toEqual({ kind: "mainPanel" });
    expect(popOutTarget("mainPanel", "video", true)).toEqual({ kind: "mainPanel" });
    expect(popOutTarget("mainPanel", "hud", false)).toEqual({ kind: "hud" });
    expect(popOutTarget("hudPanel", "video", true)).toEqual({ kind: "hud" });
  });
  it("opens the map window when the views are swapped and the panel is the map", () => {
    expect(popOutTarget("mainPanel", "map", true)).toEqual({ kind: "map" });
    expect(popOutTarget("mainPanel", "map", false)).toEqual({ kind: "map" });
  });
  it("opens telemetry and the fleet as page windows, cameras as their stream", () => {
    expect(popOutTarget("telemetry", "hud", true)).toEqual({ kind: "page", key: "telemetry" });
    expect(popOutTarget("fleetPanel", "hud", false)).toEqual({ kind: "page", key: "fleet" });
    expect(popOutTarget("rtsp://10.0.0.2:8554/cam2", "hud", true)).toEqual({ kind: "video", url: "rtsp://10.0.0.2:8554/cam2" });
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
