import { beforeEach, describe, expect, it } from "vitest";
import {
  isFoldOpen,
  registerFold,
  setAllFolds,
  setFold,
  toggleFold,
  useFolds,
} from "./folds";

describe("folds", () => {
  beforeEach(() => useFolds.getState().reset());

  it("starts collapsed", () => {
    expect(isFoldOpen("map.base")).toBe(false);
  });

  it("toggles and remembers one section", () => {
    toggleFold("map.base");
    expect(isFoldOpen("map.base")).toBe(true);
    expect(useFolds.getState().open).toEqual({ "map.base": true });
    toggleFold("map.base");
    expect(useFolds.getState().open).toEqual({});
  });

  it("expands and collapses all mounted sections of one drawer only", () => {
    const un = [
      registerFold("map.base"),
      registerFold("map.3d"),
      registerFold("app.theme"),
    ];
    setAllFolds("map", true);
    expect(isFoldOpen("map.base") && isFoldOpen("map.3d")).toBe(true);
    expect(isFoldOpen("app.theme")).toBe(false);
    setFold("app.theme", true);
    setFold("map.gone", true);
    setAllFolds("map", false);
    expect(useFolds.getState().open).toEqual({ "app.theme": true });
    un.forEach((f) => f());
  });
});
