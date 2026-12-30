import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (_: string, s: string) => `${s}://localhost/` }));

import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import type { Listing, Manifest } from "../lib/plugins";
import { useNative } from "../lib/pluginNative";
import { PluginInstallDialog, useInstallAsk } from "./PluginInstall";
import { PluginDriver } from "./PluginDriver";
import { PluginNative } from "./PluginNative";
import { PluginSettings } from "./PluginAdds";
import { usePluginSettings } from "../lib/pluginSettings";

const helper: Manifest = {
  id: "dev.example.hello-native",
  name: "Hello native",
  version: "0.1.0",
  api: 1,
  kind: "native",
  author: "a",
  license: "MIT",
  description: "d",
  category: "tools",
  source: "https://example.com/src",
  permissions: ["system.full", "notify", "flight.command"],
  net: { domains: [] },
  gadgets: [],
  native: { program: { "x86_64-unknown-linux-gnu": "bin/linux-x64/helper" } },
  vehicles: [],
  firmware: [],
  i18n: {},
};

const listing: Listing = { manifest: helper, section: "community", reviewed: true, installed: null, update: null, unverified: false, blocked: false, entry: null };

describe("full-access plugins", () => {
  it("install only after the extra tick, with the biggest label", () => {
    // Server rendering reads zustand's initial state.
    Object.assign(useInstallAsk.getInitialState(), { ask: { listing, manifest: helper, update: false } });
    const html = renderToStaticMarkup(<PluginInstallDialog />);
    expect(html).toContain('data-testid="full-access-warning"');
    expect(html).toContain('data-testid="full-access-badge"');
    expect(html).toContain("Full access to this computer");
    expect(html).toContain('data-testid="full-tick"');
    expect(html).toContain("I understand this program can do anything my user account can.");
    // Every tick starts off, so Install can't be pressed yet.
    expect(html).toMatch(/disabled=""[^>]*data-testid="plugin-install-confirm"/);
    Object.assign(useInstallAsk.getInitialState(), { ask: null });
  });

  it("show the program's state and log on the plugin's page", () => {
    Object.assign(useNative.getInitialState(), {
      status: { [helper.id]: { id: helper.id, state: "held", held: "realVehicle", error: null, attempts: 0, restarts: 2, retryMs: null, stopped: false, pid: null, dropped: 0, logs: ["hello from it"] } },
    });
    const html = renderToStaticMarkup(<PluginNative m={helper} installed />);
    expect(html).toContain('data-testid="full-access-badge"');
    expect(html).toContain("never run while a real drone is connected");
    expect(html).toContain("Restarts after a crash: 2");
    expect(html).toContain("hello from it");
    expect(html).toContain('data-testid="native-stop"');
  });

  it("show what the program reports, with copy buttons that never show their text", () => {
    Object.assign(useNative.getInitialState(), {
      status: {
        [helper.id]: {
          id: helper.id, state: "running", held: null, error: null, attempts: 0, restarts: 0, retryMs: null, stopped: false, pid: 42, dropped: 0, logs: [],
          info: { lines: ["Listening on 127.0.0.1:8749"], copy: [{ label: "HTTP client", text: "secret-token-123" }] },
        },
      },
    });
    const html = renderToStaticMarkup(<PluginNative m={helper} installed />);
    expect(html).toContain('data-testid="native-info"');
    expect(html).toContain("Listening on 127.0.0.1:8749");
    expect(html).toContain("HTTP client");
    expect(html).not.toContain("secret-token-123");
  });

  it("draw the plugin's settings once it is installed", () => {
    const m: Manifest = {
      ...helper,
      settings: [
        { id: "port", kind: "number", name: "Port", default: 8749, min: 1024, max: 65535, integer: true },
        { id: "open", kind: "toggle", name: "Open", help: "Let others in" },
        { id: "mode", kind: "choice", name: "Mode", choices: [{ id: "a", name: "A" }, { id: "b", name: "Bee" }] },
      ],
      i18n: { en: { settings: { "mode.b": "Bee (en)" } } },
    };
    Object.assign(usePluginSettings.getInitialState(), { byId: { [m.id]: { defs: m.settings!, values: { port: 9000, open: true, mode: "b" } } } });
    expect(renderToStaticMarkup(<PluginSettings m={m} installed={false} />)).toBe("");
    const html = renderToStaticMarkup(<PluginSettings m={m} installed />);
    expect(html).toContain(`data-plugin-settings="${m.id}"`);
    expect(html).toContain("Port");
    expect(html).toContain('value="9000"');
    expect(html).toContain("Let others in");
    expect(html).toContain("Bee (en)");
  });

  it("start the settings afresh for another plugin, so a half typed key isn't saved for it", () => {
    const key = (id: string) => PluginSettings({ m: { ...helper, id }, installed: true }).key;
    expect(key("dev.example.a")).toBe(key("dev.example.a"));
    expect(key("dev.example.a")).not.toBe(key("dev.example.b"));
  });

  it("start a driver's port afresh for another plugin, so an address typed for one isn't given to it", () => {
    const key = (id: string) => PluginDriver({ m: { ...helper, id, kind: "driver" }, installed: true })?.key;
    expect(key("dev.example.a")).toBe("dev.example.a");
    expect(key("dev.example.b")).toBe("dev.example.b");
  });
});
