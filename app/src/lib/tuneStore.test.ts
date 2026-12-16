import { beforeEach, describe, expect, it } from "vitest";
import { useApp } from "./store";
import { changes, discard, edit, resetTune, useTune } from "./tuneStore";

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

  it("stages, drops back-to-vehicle edits and discards", () => {
    edit("ATC_RAT_RLL_P", 0.15);
    expect(useTune.getState().pending).toEqual({ ATC_RAT_RLL_P: 0.15 });
    edit("ATC_RAT_RLL_P", 0.135);
    expect(useTune.getState().pending).toEqual({});
    edit("ATC_RAT_RLL_P", 0.15);
    discard();
    expect(changes()).toEqual([]);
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
});
