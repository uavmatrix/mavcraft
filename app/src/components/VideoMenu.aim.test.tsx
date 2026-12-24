import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useFleet } from "../lib/fleet";
import { useApp } from "../lib/store";
import { VideoMenu } from "./VideoMenu";

/** The menu's "Aim and track from video" row, with or without an active vehicle. */
function row(vehicles: unknown[]) {
  Object.assign(useFleet.getInitialState(), { vehicles });
  Object.assign(useApp.getInitialState(), { videoMenu: { x: 10, y: 10, url: "udp://0.0.0.0:5600" } });
  const button = renderToStaticMarkup(<VideoMenu />)
    .split("<button")
    .find((b) => b.includes("Aim and track from video"))!;
  return { disabled: button.includes('disabled=""'), text: button };
}

describe("aiming from the video menu", () => {
  it("can't be turned on without a vehicle to tie the stream to, and says so", () => {
    expect(row([])).toMatchObject({ disabled: true, text: expect.stringContaining("No vehicle") });
  });

  it("can be turned on with one", () => {
    expect(row([{ sysid: 1, active: true }])).toMatchObject({ disabled: false, text: expect.not.stringContaining("No vehicle") });
  });
});
