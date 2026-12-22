// Every settings drawer, and every section in one, links to its guide.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { DRAWER_DOCS, SECTION_DOCS, docUrl, sectionDoc } from "../lib/docs";
import { useFolds } from "../lib/folds";
import { sampleTelemetry } from "../lib/hudLayout";
import { useApp, type DrawerId } from "../lib/store";
import { Drawer } from "./Drawers";

/** Server rendering reads zustand's initial state, not the current one, so set both. */
function put(patch: Partial<ReturnType<typeof useApp.getState>>) {
  useApp.setState(patch);
  Object.assign(useApp.getInitialState(), patch);
}

const params = (names: Record<string, number>) => Object.fromEntries(Object.entries(names).map(([name, value], index) => [name, { name, value, ptype: 9, index }]));

const ardupilot = { firmware: "ardupilot", params: params({ BATT_LOW_VOLT: 14, FS_THR_ENABLE: 1, RTL_ALT: 3000, FENCE_ENABLE: 0, SERVO9_FUNCTION: 0, SERVO1_FUNCTION: 33, RELAY1_PIN: 54 }) };
const px4 = { firmware: "px4", params: params({ SYS_AUTOSTART: 4001, COM_LOW_BAT_ACT: 3, NAV_RCL_ACT: 2, NAV_DLL_ACT: 0, RTL_RETURN_ALT: 60, GF_ACTION: 1, PWM_MAIN_FUNC1: 101 }) };
const none = { firmware: null, params: {} };

const LEFT: DrawerId[] = ["logs", "app", "help"];
const RIGHT: DrawerId[] = ["link", "sim", "vehicle", "outputs", "preflight", "safety", "alerts", "video", "map"];

function html(id: DrawerId): string {
  const left = LEFT.includes(id);
  put(left ? { appDrawer: id } as never : { drawer: id });
  return renderToStaticMarkup(<Drawer side={left ? "left" : "right"} />);
}

const links = (s: string) => [...s.matchAll(/data-testid="read-more" data-url="([^"]+)"/g)].map((m) => m[1]);
const folds = (s: string) => [...s.matchAll(/data-fold="([^"]+)"/g)].map((m) => m[1]);

describe("Read more", () => {
  for (const [kind, v] of Object.entries({ ardupilot, px4, none })) {
    const t = v.firmware ? ({ ...sampleTelemetry(Date.now()), sysid: 1, firmware: v.firmware, armed: false, cpu_load: 20, link_loss_pct: 0, link_msgs_per_s: 40, vibe_x: 5, vibe_y: 5, vibe_z: 5 } as never) : null;
    for (const id of RIGHT)
      it(`${id} drawer, ${kind}: every section has a guide and shows its link when open`, () => {
        put({ t, vehicleSeen: !!t, connected: !!t, params: v.params as never, paramProgress: null });
        const ids = folds(html(id));
        if (id !== "sim" && t) expect(ids.length).toBeGreaterThan(0);
        const missing = ids.filter((k) => !sectionDoc(k));
        expect(missing, "add these to SECTION_DOCS in lib/docs.ts, and to the guide").toEqual([]);

        const open = Object.fromEntries(ids.map((k) => [k, true]));
        useFolds.setState({ open });
        Object.assign(useFolds.getInitialState(), { open });
        const shown = links(html(id));
        expect(shown).toContain(docUrl(DRAWER_DOCS[id]!));
        for (const k of ids) expect(shown, k).toContain(docUrl(sectionDoc(k)!));
      });
  }

  it("is on the sections of the Logs, App and Help drawers and of Connections > Advanced", () => {
    const shown = (id: DrawerId, keys: (keyof typeof SECTION_DOCS)[]) => {
      const l = links(html(id));
      for (const k of keys) expect(l, k).toContain(docUrl(SECTION_DOCS[k]));
    };
    shown("logs", ["logRecording", "logOperator", "logFiles"]);
    shown("app", ["appearance", "units", "assistant", "plugins", "agentLimits", "updates", "fileTypes"]);
    shown("help", ["diagnostics", "updates"]);
    shown("link", ["groundStation", "forwarding", "cot", "rates", "signing"]);
  });
});
