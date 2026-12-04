import { describe, expect, it } from "vitest";
import branding from "../branding.json";
import { helpLinks, SHORTCUTS } from "./help";

describe("help page", () => {
  it("lists every shortcut once", () => {
    const keys = SHORTCUTS.map((s) => s.label);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain("app.keys.hud");
  });

  it("hides links that are empty in branding.toml", () => {
    expect(branding.links.forum).toBe("");
    expect(helpLinks().map((l) => l.id)).not.toContain("forum");
    expect(helpLinks().find((l) => l.id === "support")?.url).toBe(`mailto:${branding.links.supportEmail}`);
  });
});
