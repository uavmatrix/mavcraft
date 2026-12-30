import { describe, expect, it } from "vitest";
import { auxChoices, freeSlot, inRange, isLinked, isUsed, newRange, snap, trackPct, UNUSED, usedSlots } from "./mspModes";

const setup = {
  modes: [
    { id: 0, name: "ARM" },
    { id: 1, name: "ANGLE" },
    { id: 2, name: "HORIZON" },
  ],
  ranges: [{ mode: 0, aux: 0, start_us: 1700, end_us: 2100 }, { mode: 1, aux: 1, start_us: 1300, end_us: 1700 }, UNUSED, UNUSED],
};

describe("MSP mode ranges", () => {
  it("snaps to the board's 25 µs steps", () => {
    expect(snap(1712)).toBe(1700);
    expect(snap(1713)).toBe(1725);
    expect(snap(500)).toBe(900);
    expect(snap(2500)).toBe(2100);
  });

  it("knows used slots and the next free one", () => {
    expect(usedSlots(setup).map((x) => x.slot)).toEqual([0, 1]);
    expect(freeSlot(setup)).toBe(2);
    expect(isUsed(UNUSED)).toBe(false);
  });

  it("keeps Betaflight's linked slots out of reach", () => {
    const linked = { ...setup, ranges: [setup.ranges[0], { ...UNUSED, mode: 13, linked: 1 }, UNUSED] };
    expect(usedSlots(linked).map((x) => x.slot)).toEqual([0, 1]);
    expect(freeSlot(linked)).toBe(2);
    expect(isLinked(linked.ranges[1])).toBe(true);
    expect(isLinked(UNUSED)).toBe(false);
  });

  it("proposes the first mode without a range on a free channel", () => {
    expect(newRange(setup)).toEqual({ mode: 2, aux: 2, start_us: 1700, end_us: 2100, linked: null });
    const noArm = { ...setup, ranges: [UNUSED] };
    expect(newRange(noArm).mode).toBe(0);
  });

  it("offers the channel a range already uses, however high", () => {
    // Betaflight has AUX 1-14 (18 channels), INAV AUX 1-30 (34).
    expect(auxChoices(0)).toHaveLength(14);
    expect(auxChoices(13)).toEqual(auxChoices(0));
    expect(auxChoices(29)).toEqual([...auxChoices(0), 29]);
  });

  it("checks a channel like each firmware does", () => {
    const top = { mode: 0, aux: 0, start_us: 1700, end_us: 2100 };
    expect(inRange(1700, top, "inav")).toBe(true);
    // iNav: up to but not including the end, also at 2100.
    expect(inRange(2100, top, "inav")).toBe(false);
    // Betaflight: a range ending at 2100 is open at the top.
    expect(inRange(2100, top, "betaflight")).toBe(true);
    expect(inRange(1699, top, "betaflight")).toBe(false);
    expect(inRange(undefined, top, "inav")).toBe(false);
    expect(trackPct(1500)).toBe(50);
  });
});
