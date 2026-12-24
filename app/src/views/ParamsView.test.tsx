import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { sampleTelemetry } from "../lib/hudLayout";
import { claimParamDraft, useParamDraft } from "../lib/paramDraft";
import { shownSysid } from "../lib/fleet";
import { ParamsView } from "./ParamsView";

it("still has the values typed before another view was opened, ready to write", () => {
  const params = Object.fromEntries([["BATT_LOW_VOLT", 14], ["FS_THR_ENABLE", 1]].map(([name, value], index) => [name, { name, value, ptype: 9, index }]));
  const state = { connected: true, vehicleSeen: true, t: { ...sampleTelemetry(Date.now()), sysid: 1 }, params, paramsOf: 1 } as Partial<ReturnType<typeof useApp.getState>>;
  // Server rendering reads zustand's initial state, not the current one.
  useApp.setState(state);
  Object.assign(useApp.getInitialState(), state);
  const write = () => renderToStaticMarkup(<ParamsView />).match(/Write \d+ change/)?.[0];
  expect(write()).toBe("Write 0 change");
  claimParamDraft(`${shownSysid()}:1`);
  Object.assign(useParamDraft.getInitialState(), { of: useParamDraft.getState().of, edits: { BATT_LOW_VOLT: "14.4" } });
  expect(write()).toBe("Write 1 change");
});
