import { beforeEach, describe, expect, it, vi } from "vitest";
import { fieldKeys } from "./fieldKeys";

const commit = vi.fn();
const reset = vi.fn();
let keys = fieldKeys({ current: false }, commit, reset);
// Leaving the field runs onBlur at once, as in the browser.
const press = (key: string) => keys.onKeyDown({ key, currentTarget: { blur: () => keys.onBlur() } as HTMLInputElement });

beforeEach(() => {
  commit.mockClear();
  reset.mockClear();
  keys = fieldKeys({ current: false }, commit, reset);
});

describe("a field that holds one value", () => {
  it("commits on Enter and on leaving it", () => {
    press("Enter");
    expect(commit).toHaveBeenCalledTimes(1);
    keys.onBlur();
    expect(commit).toHaveBeenCalledTimes(2);
    expect(reset).not.toHaveBeenCalled();
  });
  it("puts the old value back on Escape and commits nothing", () => {
    press("Escape");
    expect(reset).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });
  it("commits again the next time", () => {
    press("Escape");
    press("Enter");
    expect(commit).toHaveBeenCalledTimes(1);
  });
});
