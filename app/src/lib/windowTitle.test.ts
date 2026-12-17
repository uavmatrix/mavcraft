import { describe, expect, it } from "vitest";
import branding from "../branding.json";
import { windowTitle } from "./windowTitle";

describe("windowTitle", () => {
  it("ends with the app name", () => {
    expect(windowTitle("Map")).toBe(`Map · ${branding.name}`);
  });
  it("is just the app name when there is nothing to show", () => {
    expect(windowTitle("  ")).toBe(branding.name);
  });
});
