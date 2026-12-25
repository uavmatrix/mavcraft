import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { FleetVehicle } from "../lib/core";
import { drawerIssues, inModal, issueText, modalOpen, otherLinks } from "./Drawers";

// Just enough of an element for closest(): `inside` lists the selectors it sits within.
const el = (inside: string[]) => ({
  closest: (sel: string) => (sel.split(",").some((s) => inside.includes(s.trim())) ? {} : null),
});

describe("drawer outside-press check", () => {
  it("treats presses in a modal dialog or its backdrop as not outside the drawer", () => {
    expect(inModal(el(['[aria-modal="true"]']) as unknown as EventTarget)).toBe(true);
    expect(inModal(el(["[data-modal]"]) as unknown as EventTarget)).toBe(true);
  });
  it("still closes for presses on the map or other plain elements", () => {
    expect(inModal(el([]) as unknown as EventTarget)).toBe(false);
    expect(inModal(null)).toBe(false);
    expect(inModal({} as EventTarget)).toBe(false);
  });
});

describe("dialogs and menus that take Escape before the drawer", () => {
  // A dialog in the page: hidden ones (display: none) have no boxes.
  const page = (...shown: boolean[]) =>
    vi.stubGlobal("document", {
      querySelector: () => (shown.length ? {} : null),
      querySelectorAll: () => shown.map((s) => ({ getClientRects: () => (s ? [{}] : []) })),
    });
  afterEach(() => vi.unstubAllGlobals());

  it("counts one that is on screen", () => {
    page(false, true);
    expect(modalOpen()).toBe(true);
  });
  it("leaves out the hidden Data attribution dialog the 3D map keeps in the page", () => {
    page(false);
    expect(modalOpen()).toBe(false);
    page();
    expect(modalOpen()).toBe(false);
  });
});

describe("drawer issue lines", () => {
  const notConnected = { level: "warn" as const, key: "notConnected" };
  const lost = { level: "error" as const, key: "linkLost" };
  it("leave Not connected to the Connections drawer's own card", () => {
    expect(drawerIssues("link", [notConnected])).toEqual([]);
    expect(drawerIssues("link", [lost, notConnected])).toEqual([lost]);
  });
  it("keep it in other drawers, and drop ok lines", () => {
    expect(drawerIssues("vehicle", [notConnected, { level: "ok", key: "preflightDone" }])).toEqual([notConnected]);
  });
  it("put the drone's name in front", () => {
    const lossy = { level: "warn" as const, key: "linkLossy", vars: { pct: 6 } };
    expect(issueText(i18n.t, { ...lossy, who: "Acme 1" })).toBe("Acme 1 · High packet loss (6%)");
    expect(issueText(i18n.t, lossy)).toBe("High packet loss (6%)");
  });
  it("take in the drones that aren't active, only when something is wrong", () => {
    const v = (o: Partial<FleetVehicle>) => ({ sysid: 1, class: "copter", link: "", active: false, health: "ok", link_loss_pct: 0, ...o }) as FleetVehicle;
    expect(otherLinks([v({ active: true, link_loss_pct: 50 }), v({ sysid: 2, link_loss_pct: 4 })])).toBe("");
    expect(JSON.parse(otherLinks([v({ sysid: 2, link_loss_pct: 6.2 }), v({ sysid: 3, health: "lost" })]))).toMatchObject([
      { lost: false, loss: 6 },
      { lost: true, loss: 0 },
    ]);
  });
});
