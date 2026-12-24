import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ autoConnect: vi.fn() }));
vi.mock("./core", async (original) => {
  const real = await original<typeof import("./core")>();
  return { ...real, core: { ...real.core, autoConnect: h.autoConnect } };
});

import { autoDetect } from "./actions";
import { useApp } from "./store";

describe("the search for a vehicle at the start", () => {
  beforeEach(() => useApp.getState().set({ connected: false, demo: false, linkUrl: null, searching: false }));

  it("listens where nothing was found", async () => {
    h.autoConnect.mockResolvedValue({ url: "udpin:0.0.0.0:14550", found: false, superseded: false });
    await autoDetect();
    expect(useApp.getState()).toMatchObject({ connected: true, linkUrl: "udpin:0.0.0.0:14550", searching: false });
  });

  it("leaves a demo alone that was started meanwhile", async () => {
    h.autoConnect.mockImplementation(async () => {
      useApp.getState().set({ connected: true, demo: true, linkUrl: "udpin:127.0.0.1:14600" });
      return { url: "udpin:127.0.0.1:14600", found: false, superseded: true };
    });
    await autoDetect();
    expect(useApp.getState()).toMatchObject({ demo: true, linkUrl: "udpin:127.0.0.1:14600", searching: false });
  });
});
