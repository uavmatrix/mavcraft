import { describe, expect, it } from "vitest";
import { DOCS_LOCALES, DRAWER_DOCS, PLUGIN_DEV_DOCS, SECTION_DOCS, docUrl, sectionDoc } from "./docs";
import { LANGUAGES } from "./language";

describe("guide links", () => {
  const paths = [...Object.values(DRAWER_DOCS), ...Object.values(SECTION_DOCS)];

  it("point at a MavCraft guide page, with or without a place on it", () => {
    // The slash before the "#" is the docs site's own form: without it the site redirects.
    for (const path of paths) expect(path).toMatch(/^([a-z0-9-]+\/)+(#[a-z0-9-]+)?$/);
    expect(PLUGIN_DEV_DOCS).toBe("https://docs.uavmatrix.com/mavcraft/plugins/developers/");
  });

  it("open in the app's language", () => {
    expect(docUrl("settings/go-live/", "en")).toBe("https://docs.uavmatrix.com/mavcraft/settings/go-live/");
    expect(docUrl("settings/go-live/", "es")).toBe("https://docs.uavmatrix.com/es/mavcraft/settings/go-live/");
    expect(docUrl("settings/go-live/", "zh-Hans")).toBe("https://docs.uavmatrix.com/zh-cn/mavcraft/settings/go-live/");
    expect(docUrl("settings/go-live/", "sr-Latn")).toBe("https://docs.uavmatrix.com/sr/mavcraft/settings/go-live/");
    // A new app language needs its docs first: uavcast-pro-docs, website/README.md.
    const codes = LANGUAGES.map((l) => l.code).filter((code) => code !== "en");
    expect(Object.keys(DOCS_LOCALES)).toEqual(codes);
  });

  it("gives nothing for a section without a guide", () => {
    expect(sectionDoc("video.goLive")).toBe("settings/go-live/");
    expect(sectionDoc("video.nothing")).toBeUndefined();
  });
});
