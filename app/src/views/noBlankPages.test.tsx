// Every settings drawer and Setup page must show something on every kind of
// vehicle: real ArduPilot, real PX4, and a board that says PX4 in its
// heartbeat but uses its own parameter names (some third-party autopilots do).
// SITL never caught the last kind: it only runs real ArduPilot and PX4.
import { beforeEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp, type DrawerId } from "../lib/store";
import { sampleTelemetry } from "../lib/hudLayout";
import { Drawer } from "../components/Drawers";
import { SetupView } from "./SetupView";
import { SETUP_PAGES } from "../lib/setupPages";
import { t } from "i18next";

const p = (names: Record<string, number>) => Object.fromEntries(Object.entries(names).map(([name, value], index) => [name, { name, value, ptype: 9, index }]));

const VEHICLES = {
  ardupilot: {
    firmware: "ardupilot",
    params: p({ FORMAT_VERSION: 120, FRAME_CLASS: 1, FRAME_TYPE: 1, BATT_MONITOR: 4, BATT_LOW_VOLT: 14, FS_THR_ENABLE: 1, RTL_ALT: 3000, FENCE_ENABLE: 0, ARMING_CHECK: 1, FLTMODE1: 0, ATC_RAT_RLL_P: 0.1, SERVO1_FUNCTION: 33, MOT_SPIN_ARM: 0.1 }),
  },
  px4: {
    firmware: "px4",
    params: p({ SYS_AUTOSTART: 4001, COM_LOW_BAT_ACT: 3, NAV_RCL_ACT: 2, NAV_DLL_ACT: 0, RTL_RETURN_ALT: 60, GF_ACTION: 1, COM_FLTMODE1: 0, MC_ROLLRATE_P: 0.15, PWM_MAIN_FUNC1: 101, CA_ROTOR_COUNT: 4, COM_ARM_WO_GPS: 1 }),
  },
  "px4-id-other-params": {
    firmware: "px4",
    params: p({ FS_RC_ACT: 2, RTL_HEIGHT: 40, PID_ROLL_P: 0.15, MODE_CH: 5, ARM_CHECK: 1, MOT_TYPE: 1, ESC_PROTO: 1, IMU_FILTER: 20 }),
  },
} as const;

/**
 * Server rendering reads zustand's initial state, not the current one, so the
 * test sets both.
 */
function put(patch: Partial<ReturnType<typeof useApp.getState>>) {
  useApp.setState(patch);
  Object.assign(useApp.getInitialState(), patch);
}

/** Visible text, without tags. */
const text = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** The drawer body's text, below its header, without the "Show all parameters" link. */
function drawerText(id: DrawerId): string {
  put({ drawer: id });
  const html = renderToStaticMarkup(<Drawer side="right" />);
  const body = html.split('class="drawer-body flex-1')[1] ?? "";
  return text("<x " + body).replace(t("params.showAll"), "").trim();
}

function setupText(page: (typeof SETUP_PAGES)[number]): string {
  put({ setupPage: page, view: "setup" });
  return text(renderToStaticMarkup(<SetupView only={page} />)).replace(t("params.showAll"), "").trim();
}

const FLIGHT_DRAWERS: DrawerId[] = ["vehicle", "outputs", "preflight", "safety", "alerts", "video", "map", "status"];

for (const [kind, v] of Object.entries(VEHICLES)) {
  describe(`no blank pages: ${kind}`, () => {
    beforeEach(() => {
      put({ t: { ...sampleTelemetry(Date.now()), sysid: 1, firmware: v.firmware, armed: false, cpu_load: 20, link_loss_pct: 0, link_msgs_per_s: 40, vibe_x: 5, vibe_y: 5, vibe_z: 5 } as never, vehicleSeen: true, connected: true, params: v.params, paramProgress: null });
    });
    for (const id of FLIGHT_DRAWERS) {
      it(`${id} drawer`, () => {
        expect(drawerText(id).length, `${id} drawer is empty`).toBeGreaterThan(20);
      });
    }
    for (const page of SETUP_PAGES) {
      it(`Setup > ${page}`, () => {
        expect(setupText(page).length, `Setup > ${page} is empty`).toBeGreaterThan(20);
      });
    }
  });
}
