// "A link from last time could not open. Check it in Connections." There it is.
import { beforeEach, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { useFleet } from "../lib/fleet";
import { useReopen } from "../lib/savedFleets";
import { LinkDrawer } from "./LinkDrawer";

const [open, off] = ["tcpout:10.0.0.1:5760", "tcpout:10.0.0.44:5760"];

/** The links from last time the drawer shows as not open. Server rendering reads zustand's initial state. */
function notOpen(reopen: Partial<ReturnType<typeof useReopen.getState>>, links = [open]) {
  Object.assign(useApp.getInitialState(), { connected: true, demo: false, linkUrl: open });
  Object.assign(useFleet.getInitialState(), { links });
  Object.assign(useReopen.getInitialState(), { restoring: false, pending: [off], ...reopen });
  return [...renderToStaticMarkup(<LinkDrawer />).matchAll(/data-not-open="([^"]+)"/g)].map((m) => m[1]);
}

beforeEach(() => useReopen.setState(useReopen.getInitialState()));

it("shows a link from last time that did not open, until it does", () => {
  expect(notOpen({})).toEqual([off]);
  expect(notOpen({}, [open, off])).toEqual([]);
  expect(notOpen({ pending: [] })).toEqual([]);
});

it("does not call links failed that are still being opened", () => {
  expect(notOpen({ restoring: true })).toEqual([]);
});

it("lists none during a log replay, which brings the live links back itself", () => {
  expect(notOpen({}, ["replay:flight.tlog"])).toEqual([]);
});
