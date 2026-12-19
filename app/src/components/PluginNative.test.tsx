import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (_: string, s: string) => `${s}://localhost/` }));

import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import type { Listing, Manifest } from "../lib/plugins";
import { useNative } from "../lib/pluginNative";
import { PluginInstallDialog, useInstallAsk } from "./PluginInstall";
import { PluginNative } from "./PluginNative";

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
});
