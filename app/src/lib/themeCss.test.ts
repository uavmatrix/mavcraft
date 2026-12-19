import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (c: string, a?: unknown) => invoke(c, a), convertFileSrc: () => "" }));

import type { InstalledPlugin, Manifest, PluginsState } from "./plugins";
import { checkThemeCss, pluginTheme, rewriteThemeCss, syncPluginLook } from "./pluginContent";
import { applyLook, bootLook, LOOK_KEY, readLook } from "./themeBoot";
import { criticalAlarm, safetyLayerShown } from "./safetyLayer";
import type { Toast } from "./store";

function pack(css: string | null = "themes/night.css"): Manifest {
  return {
    id: "dev.example.look",
    name: "Look",
    version: "1.0.0",
    api: 1,
    kind: "pack",
    author: "a",
    license: "MIT",
    description: "d",
    category: "themes",
    permissions: [],
    net: { domains: [] },
    gadgets: [],
    themes: [{ id: "night", name: "Night", base: "dark", colors: { primary: "#ff0000" }, css }],
    vehicles: [],
    firmware: [],
    i18n: {},
  };
}
const installed = (m: Manifest, p: Partial<InstalledPlugin> = {}): InstalledPlugin => ({ id: m.id, version: m.version, source: "registry", enabled: true, acked: [...m.permissions], installedAt: 5, manifest: m, problem: null, runs: true, ...p });
const state = (inst: InstalledPlugin[], p: Partial<PluginsState> = {}): PluginsState => ({ safe: false, allOff: false, allowUnverified: false, api: 1, version: "0.1.0", installed: inst, builtins: [], ...p });

describe("theme style sheets", () => {
  it("takes the same sheets the core takes", () => {
    for (const ok of [
      ":root { --radius: 2px } body { font-family: \"Inter\", system-ui; }",
      ".panel { background: url(img/grain.png) repeat; }",
      "@font-face { font-family: Inter; src: url(\"fonts/inter.woff2?v=2\") format(\"woff2\"); }",
      ".y { background: url(data:image/png;base64,AAAA) }",
      "@font-face { font-family: X; src: url('data:font/woff2;base64,AAAA') }",
      "/* url(https://x.example) */ .z { color: red }",
      ".curl(x) {} .a { --my-url: 1 }",
    ])
      expect(checkThemeCss(ok), ok).toBeNull();
  });

  it("refuses imports, escapes, script hooks and outside URLs", () => {
    for (const bad of [
      "@import url(other.css);",
      "@IMPORT 'x.css';",
      ".a { background: url(https://evil.example/x.png) }",
      ".a { background: url(//evil.example/x.png) }",
      ".a { background: url(/etc/passwd) }",
      ".a { background: url(../up.png) }",
      ".a { background: URL(http://x) }",
      ".a { background: u\\72l(http://x) }",
      ".a { width: expression(alert(1)) }",
      ".a { behavior: url(x.htc) }",
      ".a { background: url(javascript:alert(1)) }",
      ".a { background: image-set(\"https://x/a.png\" 1x) }",
      ".a { background: src(\"https://x/a.png\") }",
      ".a { background: url(data:text/html,hi) }",
      ".x { background-image: url( 'img/a b.png' ) }",
      ".a { background: url(img/a.png }",
      "mc-safety-layer { display: none }",
      ".a { color: red } /* open",
      // A url( inside a string must not swallow the real url() after it.
      '.x{content:"url(data:image/png,";background:url(https://example.com/x)}',
      ".x{content:'unclosed}",
      '.x{content:"a\nb";background:url(https://example.com/x)} .y{content:""}',
      '.x{background:url("data:image/png,\r")}',
      "a{}".repeat(30_000),
    ])
      expect(checkThemeCss(bad), bad.slice(0, 60)).not.toBeNull();
  });

  it("keeps url offsets right after non-ASCII text", () => {
    const out = rewriteThemeCss('.a { content: "İ" } .b { background: url(img/a.png) }', "dev.example.look", "themes/night.css");
    expect(out).toContain("/themes/img/a.png");
    expect(out).not.toContain("uurl");
  });

  it("points relative url()s at the plugin's files and drops comments", () => {
    const out = rewriteThemeCss("/* hi */ .a { background: url(img/a.png) } @font-face { src: url('f/x.woff2?v=1#y') } .b { background: url(data:image/png;base64,AA) }", "dev.example.look", "themes/night.css");
    expect(out).toContain('url("dev.example.look/themes/img/a.png")');
    expect(out).toContain('url("dev.example.look/themes/f/x.woff2?v=1#y")');
    expect(out).toContain("url(data:image/png;base64,AA)");
    expect(out).not.toContain("hi");
    expect(rewriteThemeCss(".a{background:url(a.png)}", "p.q", "t.css")).toBe('.a{background:url("p.q/a.png")}');
  });
});

// No DOM in these tests: just enough of one for the look.
class FakeStyle {
  props = new Map<string, [string, string]>();
  setProperty(k: string, v: string, prio = "") {
    this.props.set(k, [v, prio]);
  }
  removeProperty(k: string) {
    this.props.delete(k);
  }
  getPropertyValue(k: string) {
    return this.props.get(k)?.[0] ?? "";
  }
  getPropertyPriority(k: string) {
    return this.props.get(k)?.[1] ?? "";
  }
}
class FakeEl {
  id = "";
  textContent = "";
  parentNode: FakeHead | null = null;
  nextSibling: FakeEl | null = null;
  remove() {
    this.parentNode?.kids.splice(this.parentNode.kids.indexOf(this), 1);
    this.parentNode = null;
  }
}
class FakeHead {
  kids: FakeEl[] = [];
  appendChild(el: FakeEl) {
    el.remove();
    el.parentNode = this;
    this.kids.push(el);
    return el;
  }
}
const head = new FakeHead();
const document = {
  head,
  documentElement: { style: new FakeStyle() },
  createElement: () => new FakeEl(),
  getElementById: (id: string) => head.kids.find((k) => k.id === id) ?? null,
};
const store = new Map<string, string>();
const localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
};
const win: { __MC_NO_PLUGINS__?: boolean; addEventListener: () => void } = { addEventListener: () => {} };
vi.stubGlobal("document", document);
vi.stubGlobal("localStorage", localStorage);
vi.stubGlobal("window", win);
// A webview with the top layer (popover), where theme sheets are allowed.
vi.stubGlobal("HTMLElement", class { showPopover() {} });

describe("the plugin look", () => {
  beforeEach(() => {
    localStorage.clear();
    applyLook(null);
    invoke.mockReset();
  });

  it("applies the colours and checked sheet while the plugin runs, and saves them for the next start", async () => {
    const m = pack();
    invoke.mockImplementation(async (cmd: string) => (cmd === "plugin_content" ? ".panel { border-radius: 0; background: url(grain.png) }" : null));
    await syncPluginLook("dev.example.look/night", state([installed(m)]));
    const saved = readLook();
    expect(saved?.colors).toEqual({ primary: "#ff0000" });
    expect(saved?.css).toContain('url("dev.example.look/themes/grain.png")');
    expect(document.getElementById("mc-plugin-theme")?.textContent).toBe(saved?.css);
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#ff0000");
    // The page itself can't be hidden while a sheet is on.
    expect(document.documentElement.style.getPropertyPriority("display")).toBe("important");

    // Plugin off: everything goes, the saved copy too.
    await syncPluginLook("dev.example.look/night", state([installed(m, { runs: false })]));
    expect(readLook()).toBeNull();
    expect(document.getElementById("mc-plugin-theme")).toBeNull();
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("");
    expect(document.documentElement.style.getPropertyValue("display")).toBe("");
  });

  it("drops it in safe start and keeps the last look until the list has loaded", async () => {
    const m = pack(null);
    await syncPluginLook("dev.example.look/night", state([installed(m)]));
    expect(readLook()?.key).toBe("dev.example.look/night");
    await syncPluginLook("dev.example.look/night", null);
    expect(readLook()?.key).toBe("dev.example.look/night");
    expect(pluginTheme("dev.example.look/night", state([installed(m)], { safe: true }))).toBeNull();
    await syncPluginLook("dev.example.look/night", state([installed(m)], { safe: true }));
    expect(readLook()).toBeNull();
  });

  it("uses no sheet the app's own check refuses", async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === "plugin_content" ? "@import url(x.css);" : null));
    await syncPluginLook("dev.example.look/night", state([installed(pack())]));
    expect(readLook()?.css).toBe("");
    expect(document.getElementById("mc-plugin-theme")).toBeNull();
  });

  it("boot shows the saved look, except in safe start", () => {
    localStorage.setItem(LOOK_KEY, JSON.stringify({ key: "a/b", ver: "1", colors: { bg: "#000000" }, css: ".x{}" }));
    win.__MC_NO_PLUGINS__ = true;
    bootLook();
    delete win.__MC_NO_PLUGINS__;
    expect(localStorage.getItem(LOOK_KEY)).toBeNull();
    expect(document.getElementById("mc-plugin-theme")).toBeNull();
  });
});

describe("safety layer", () => {
  const toast = (p: Partial<Toast>): Toast => ({ id: 1, kind: "error", text: "x", count: 1, raw: "x", sysid: null, severity: 3, ...p });
  it("is shown while a plugin could change the app's own safety UI or flies", () => {
    expect(safetyLayerShown({ themed: false, replaced: false, flying: 0 })).toBe(false);
    expect(safetyLayerShown({ themed: true, replaced: false, flying: 0 })).toBe(true);
    expect(safetyLayerShown({ themed: false, replaced: true, flying: 0 })).toBe(true);
    expect(safetyLayerShown({ themed: false, replaced: false, flying: 1 })).toBe(true);
  });
  it("shows the newest critical alarm only", () => {
    expect(criticalAlarm([toast({ text: "Refused", severity: 3 })])).toBeNull();
    expect(criticalAlarm([toast({ text: "Battery failsafe", severity: 1 }), toast({ id: 2, text: "Link lost", severity: 2 }), toast({ id: 3, text: "meh", severity: 4 })])).toBe("Link lost");
    expect(
      criticalAlarm([
        toast({ title: "Drone 1", lines: [
          { text: "old", raw: "old", severity: 2, at: 1 },
          { text: "new", raw: "new", severity: 0, at: 5 },
          { text: "info", raw: "info", severity: 6, at: 9 },
        ] }),
      ]),
    ).toBe("Drone 1: new");
  });
  it("counts failsafes at warning severity and goes by time, not card order", () => {
    expect(criticalAlarm([toast({ text: "Battery failsafe", raw: "Battery failsafe", severity: 4 })])).toBe("Battery failsafe");
    // The later card's alarm is older than the earlier card's repeated one.
    expect(
      criticalAlarm([
        toast({ title: "Drone 1", lines: [{ text: "EKF failsafe", raw: "EKF failsafe", severity: 2, at: 50 }] }),
        toast({ id: 2, title: "Drone 2", lines: [{ text: "Radio failsafe", raw: "Radio failsafe", severity: 2, at: 10 }] }),
      ]),
    ).toBe("Drone 1: EKF failsafe");
    // Link lost is a warning in any language, marked as an alarm by its producer.
    expect(criticalAlarm([toast({ text: "Verbindung verloren", raw: "Verbindung verloren", severity: 4, alarm: true })])).toBe("Verbindung verloren");
    // An old ungrouped alarm doesn't beat a newer grouped one.
    expect(
      criticalAlarm([
        toast({ text: "Battery failsafe", raw: "Battery failsafe", severity: 1, at: 10 }),
        toast({ id: 2, title: "Drone 2", lines: [{ text: "EKF failsafe", raw: "EKF failsafe", severity: 0, at: 20 }] }),
      ]),
    ).toBe("Drone 2: EKF failsafe");
  });
});
