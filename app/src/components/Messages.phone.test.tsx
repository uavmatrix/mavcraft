// A phone's Messages panel: the message itself comes before where it came from and how often.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "../i18n";
import { useApp } from "../lib/store";
import { useMessageLog } from "../lib/messageLog";

const on = vi.hoisted(() => ({ phone: true }));
vi.mock("../lib/platform", async (load) => {
  const real = await load<typeof import("../lib/platform")>();
  return Object.defineProperties({ ...real }, { isPhone: { get: () => on.phone }, isMobile: { get: () => on.phone } });
});
const { Messages, logRow } = await import("./Messages");

function row(phone: boolean) {
  on.phone = phone;
  vi.stubGlobal("window", { innerHeight: 360 });
  const settings = { ...useApp.getState().settings, logOpen: true };
  const at = Date.now();
  const autopilot = [2, 1].map((id) => ({ id, severity: 6, text: "PreArm: Need Position Estimate", at: at - (2 - id) * 500, source: "autopilot" as const, sysid: 1 }));
  Object.assign(useApp.getInitialState(), { settings });
  Object.assign(useMessageLog.getInitialState(), { autopilot });
  try {
    return renderToStaticMarkup(<Messages />).split("data-row=")[1];
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("a message row", () => {
  it("on a phone is the time, the text on up to two lines and the count", () => {
    const html = row(true);
    expect(html).toContain("PreArm: Need Position Estimate");
    expect(html).toContain("line-clamp-2");
    expect(html).toContain("×2");
    expect(html).not.toContain("Autopilot");
    expect(html).not.toContain("every 0.5 s");
  });

  it("on a desktop also says where it came from and how often", () => {
    const html = row(false);
    expect(html).toContain("PreArm: Need Position Estimate");
    expect(html).toContain("Autopilot");
    expect(html).toContain("every 0.5 s");
  });

  it("on a phone says how often and from where once it is tapped open", () => {
    on.phone = true;
    const item = { id: 1, severity: 6, text: "PreArm: Need Position Estimate", at: 1000, source: "autopilot" as const, sysid: 1 };
    const flags = { open: true, unread: false, flash: false, muted: false, silence: null, now: 1000, manyVehicles: false, toggle: () => {} };
    const html = renderToStaticMarkup(logRow(i18n.t, { key: "k", item, first: 0, last: 1000, count: 2, every: 0.5, ids: [1, 2] } as never, flags as never));
    expect(html).toContain("every 0.5 s");
    expect(html).toContain("Autopilot");
  });
});
