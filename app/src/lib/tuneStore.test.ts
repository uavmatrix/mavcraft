import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { dropParamDraft } from "./paramDraft";
import { useApp } from "./store";
import { changes, discard, edit, openReview, resetTune, reviewUndo, useTune, writeReviewed } from "./tuneStore";

const params = {
  ATC_RAT_RLL_P: { value: 0.135 },
  ATC_RAT_PIT_P: { value: 0.135 },
  ATC_RAT_RLL_I: { value: 0.135 },
  ATC_RAT_PIT_I: { value: 0.135 },
};

describe("staged tuning edits", () => {
  beforeEach(() => {
    useApp.setState({ params: params as never });
    resetTune();
  });

  it("forgets the edits and the undo of a drone whose link was replaced", () => {
    edit("ATC_RAT_RLL_P", 0.15);
    useTune.setState({ last: { ATC_RAT_PIT_P: 0.1 } });
    // actions.ts does this for each opened link, whatever page is open.
    dropParamDraft();
    expect(useTune.getState()).toMatchObject({ pending: {}, last: {} });
  });

  it("stages, drops back-to-vehicle edits and discards", () => {
    edit("ATC_RAT_RLL_P", 0.15);
    expect(useTune.getState().pending).toEqual({ ATC_RAT_RLL_P: 0.15 });
    edit("ATC_RAT_RLL_P", 0.135);
    expect(useTune.getState().pending).toEqual({});
    edit("ATC_RAT_RLL_P", 0.15);
    discard();
    expect(changes()).toEqual([]);
  });

  it("keeps a typed gain, and whole numbers for a parameter that holds only those", () => {
    useApp.setState({ params: { THR_DZ: { value: 100, ptype: 4 }, ANGLE_MAX: { value: 3000, ptype: 4 }, ATC_RAT_RLL_P: { value: 0.135, ptype: 9 } } as never });
    edit("ATC_RAT_RLL_P", 0.1374);
    edit("THR_DZ", 90.5);
    edit("ANGLE_MAX", 3255); // 32.55° shown
    expect(useTune.getState().pending).toEqual({ ATC_RAT_RLL_P: 0.1374, THR_DZ: 91, ANGLE_MAX: 3255 });
    edit("THR_DZ", 100.4);
    expect(useTune.getState().pending).not.toHaveProperty("THR_DZ");
  });

  it("basic-page edits bring their linked values, table edits don't", () => {
    edit("ATC_RAT_RLL_P", 0.15, true);
    expect(changes().map((c) => c.name)).toEqual([
      "ATC_RAT_RLL_P",
      "ATC_RAT_PIT_P",
      "ATC_RAT_RLL_I",
      "ATC_RAT_PIT_I",
    ]);
    edit("ATC_RAT_RLL_P", 0.15);
    expect(changes().map((c) => c.name)).toEqual(["ATC_RAT_RLL_P"]);
    discard("ATC_RAT_RLL_P");
    expect(useTune.getState().linked).toEqual({});
  });

  it("going back to the vehicle's value leaves nothing to write where the ratios stay", () => {
    const uneven = { ...params, ATC_RAT_PIT_I: { value: 0.09 } };
    useApp.setState({ params: { ...uneven, H_RSC_MODE: { value: 2 } } as never });
    edit("ATC_RAT_RLL_P", 0.15, true);
    edit("ATC_RAT_RLL_P", 0.135, true);
    expect(useTune.getState().pending).toEqual({});
    // A multicopter's values are still brought in line.
    useApp.setState({ params: uneven as never });
    edit("ATC_RAT_RLL_P", 0.135, true);
    expect(changes().map((c) => c.name)).toEqual(["ATC_RAT_PIT_I"]);
  });
});

describe("writing the reviewed edits", () => {
  const show = (active: number) => useFleet.setState({ vehicles: [1, 2].map((sysid) => ({ sysid, active: sysid === active }) as FleetVehicle) });
  const setParams = () => invoke.mock.calls.filter((c) => c[0] === "set_param");

  beforeEach(() => {
    invoke.mockReset();
    invoke.mockImplementation(async () => undefined);
    show(1);
    useApp.setState({ params: params as never });
    resetTune();
    edit("ATC_RAT_RLL_P", 0.15);
    openReview();
  });

  it("keeps the old values to take the write back", async () => {
    await writeReviewed();
    expect(setParams()).toHaveLength(1);
    expect(useTune.getState()).toMatchObject({ pending: {}, review: null, writing: false, last: { ATC_RAT_RLL_P: 0.135 } });
  });
  it("offers none of the first drone's values when another became active meanwhile", async () => {
    invoke.mockImplementation(async (cmd) => {
      if (cmd !== "set_param") return;
      show(2);
      resetTune(); // the tuning page does this as the shown drone changes
    });
    await writeReviewed();
    expect(useTune.getState()).toMatchObject({ pending: {}, review: null, writing: false, last: {} });
  });
  it("keeps the edits made on the new drone while the first one's write was ending", async () => {
    invoke.mockImplementation(async (cmd) => {
      if (cmd !== "set_param") return;
      show(2);
      resetTune();
      edit("ATC_RAT_PIT_P", 0.2);
    });
    await writeReviewed();
    expect(useTune.getState()).toMatchObject({ pending: { ATC_RAT_PIT_P: 0.2 }, writing: false, last: {} });
  });
  it("drops the first drone's values when the tuning page wasn't open to do it", async () => {
    invoke.mockImplementation(async (cmd) => void (cmd === "set_param" && show(2)));
    await writeReviewed();
    expect(useTune.getState()).toMatchObject({ pending: {}, review: null, writing: false, last: {} });
  });
  it("takes the write back without the edits that wait, and keeps those", async () => {
    await writeReviewed();
    useApp.setState({ params: { ...params, ATC_RAT_RLL_P: { value: 0.15 } } as never });
    edit("ATC_RAT_PIT_P", 0.2);
    reviewUndo();
    expect(useTune.getState().review).toMatchObject([{ name: "ATC_RAT_RLL_P", from: 0.15, to: 0.135 }]);
    await writeReviewed();
    expect(setParams().at(-1)?.[1]).toMatchObject({ name: "ATC_RAT_RLL_P", value: 0.135 });
    expect(useTune.getState().pending).toEqual({ ATC_RAT_PIT_P: 0.2 });
  });
  it("can go back to a value outside the hard limits, which the vehicle had", async () => {
    useTune.setState({ pending: {}, last: { ATC_RAT_RLL_P: 0.9 } });
    reviewUndo();
    expect(useTune.getState().review).toMatchObject([{ to: 0.9, flags: ["safe", "jump"] }]);
    await writeReviewed();
    expect(setParams().at(-1)?.[1]).toMatchObject({ value: 0.9 });
  });
  it("keeps an edit that waits for the very value that goes back", async () => {
    await writeReviewed();
    useApp.setState({ params: { ...params, ATC_RAT_RLL_P: { value: 0.15 } } as never });
    edit("ATC_RAT_RLL_P", 0.2);
    reviewUndo();
    await writeReviewed();
    expect(setParams().at(-1)?.[1]).toMatchObject({ value: 0.135 });
    expect(useTune.getState().pending).toEqual({ ATC_RAT_RLL_P: 0.2 });
  });
  it("can try again what didn't go back", async () => {
    useTune.setState({ pending: {}, last: { ATC_RAT_RLL_P: 0.2, ATC_RAT_PIT_P: 0.3 } });
    invoke.mockImplementation(async (cmd, a) => {
      if (cmd === "set_param" && (a as { name: string }).name === "ATC_RAT_PIT_P") throw new Error("no answer");
    });
    reviewUndo();
    await writeReviewed();
    expect(useTune.getState()).toMatchObject({ pending: {}, review: null, last: { ATC_RAT_PIT_P: 0.3 } });
    expect(useTune.getState().last).not.toHaveProperty("ATC_RAT_RLL_P");
  });
  it("has nothing to take back when the vehicle has the values already", () => {
    useTune.setState({ pending: {}, review: null, last: { ATC_RAT_RLL_P: 0.135 } });
    reviewUndo();
    expect(useTune.getState()).toMatchObject({ review: null, last: {} });
  });
});
