// Where the badges over a video go when its picture is lost.
import { beforeAll, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useGoLive } from "../lib/goLive";
import { useHudOut } from "../lib/hudOutput";
import { useApp } from "../lib/store";
import { SYNTH_VIEW } from "../lib/synthView";
import { StreamBadges } from "./StreamBadges";
import { VideoView } from "./VideoView";

const url = "udp://0.0.0.0:5600";

beforeAll(() => {
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), { recording: { [url]: { since: Date.now(), path: "/tmp/a.mp4" } } });
  Object.assign(useGoLive.getInitialState(), { running: true, status: { state: "live" } });
  Object.assign(useHudOut.getInitialState(), { running: true, since: Date.now() });
});

it("leaves the place of the 'Lost video' notice free: all badges on one line", () => {
  const html = renderToStaticMarkup(<StreamBadges url={url} primary lost />);
  for (const text of ["REC", "LIVE", "OUT"]) expect(html).toContain(text);
  // One row that doesn't wrap, in a small panel below the notice (VideoNotice stands 16% up).
  expect(html.match(/absolute/g)).toHaveLength(1);
  expect(html).toContain("[@container(max-height:21rem)]:bottom-3");
  expect(html).not.toContain("flex-wrap");
});

it("keeps the outputs above the line for messages while the picture is live", () => {
  const html = renderToStaticMarkup(<StreamBadges url={url} primary lost={false} />);
  expect(html).toContain("bottom-8");
  expect(renderToStaticMarkup(<StreamBadges url={url} primary={false} lost />)).not.toContain("LIVE");
});

it("shows what every kind of main video is sent to: a capture device and the terrain view too", () => {
  for (const u of ["capture:?id=1&name=HDMI", SYNTH_VIEW]) {
    const html = renderToStaticMarkup(<VideoView url={u} hud="full" />);
    expect(html).toContain("LIVE");
    expect(html).toContain("OUT");
    expect(renderToStaticMarkup(<VideoView url={u} hud="full" primary={false} />)).not.toContain("LIVE");
  }
});
