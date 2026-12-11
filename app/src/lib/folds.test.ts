import { beforeEach, describe, expect, it } from "vitest";
import { isFoldOpen, registerFold, setAllFolds, setFold, toggleFold, useFolds } from "./folds";

describe("folds", () => {
  beforeEach(() => useFolds.getState().reset());

  it("starts closed, or open when it is the drawer's first section", () => {
    const un = [registerFold("map.base", true), registerFold("map.3d")];
    expect(isFoldOpen("map.base")).toBe(true);
    expect(isFoldOpen("map.3d")).toBe(false);
    un.forEach((f) => f());
  });

  it("toggles and remembers one section, also closing a default-open one", () => {
    const un = registerFold("map.base", true);
    toggleFold("map.base");
    expect(isFoldOpen("map.base")).toBe(false);
    expect(useFolds.getState().open).toEqual({ "map.base": false });
    toggleFold("map.base");
    expect(isFoldOpen("map.base")).toBe(true);
    un();
  });

  it("expands and collapses all sections of one drawer only", () => {
    const un = [registerFold("map.base", true), registerFold("map.3d"), registerFold("video.source", true)];
    setAllFolds("map", false);
    expect(isFoldOpen("map.base") || isFoldOpen("map.3d")).toBe(false);
    expect(isFoldOpen("video.source")).toBe(true);
    setFold("map.gone", false);
    setAllFolds("map", true);
    expect(useFolds.getState().open).toEqual({ "map.base": true, "map.3d": true, "map.gone": true });
    un.forEach((f) => f());
  });
});
