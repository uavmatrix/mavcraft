import { describe, expect, it, vi } from "vitest";

// The core's events, captured so the test can send them like the core does.
const handlers: Record<string, (e: { payload: unknown }) => void> = {};
const info = { connected: false, url: null as string | null, demo: false, vehicle: false };
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "link_info" ? info : cmd === "params" ? [] : undefined)),
  Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    handlers[name] = cb;
    return () => {};
  }),
}));

// The bridge sets a watchdog timer on window.
vi.stubGlobal("window", globalThis);

import { startBridge } from "./actions";
import { useApp } from "./store";

const send = async (payload: Record<string, unknown>) => {
  handlers.core({ payload });
  await new Promise((r) => setTimeout(r, 0));
};

describe("parameter download count belongs to one link", () => {
  it("a reconnect after a cut-off download starts without the old count", async () => {
    await startBridge();
    await send({ type: "linkOpened", url: "udpin:0.0.0.0:14550" });
    await send({ type: "paramProgress", received: 300, total: 1000 });
    expect(useApp.getState().paramProgress).toEqual({ received: 300, total: 1000 });
    await send({ type: "linkOpened", url: "udpin:0.0.0.0:14551" });
    expect(useApp.getState().paramProgress).toBeNull();
  });

  it("closing the last link drops the count", async () => {
    await send({ type: "paramProgress", received: 300, total: 1000 });
    info.connected = false;
    await send({ type: "linkClosed" });
    expect(useApp.getState().paramProgress).toBeNull();
  });
});
