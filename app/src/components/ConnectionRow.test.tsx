import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import type { PairCandidate, PairingState } from "../lib/core";
import { candidateKey, useFleet } from "../lib/fleet";
import { ConnectionRow } from "./ConnectionList";

const url = "tcpout:10.0.0.3:5760";

/** The row of `url` with no fleet vehicle on it, and these new vehicles heard. */
function row(candidates: PairCandidate[], hidden: string[] = [], second_links: PairingState["second_links"] = []) {
  // Server rendering reads zustand's initial state.
  Object.assign(useFleet.getInitialState(), { vehicles: [], hidden, pairing: { candidates, free_sysid: 9, taken_sysids: [], second_links } });
  return renderToStaticMarkup(<ConnectionRow url={url} removable />);
}
const heard = (sysid: number, link = url): PairCandidate => ({ sysid, link, class: "copter", firmware: "ardupilot", armed: false, age_ms: 200, can_add: true, clash: false, direct: false });

it("does not say nothing was heard on a link whose vehicle waits in the Fleet list", () => {
  expect(row([])).toContain("No vehicle heard yet");
  expect(row([heard(3, "udpin:0.0.0.0:14550")])).toContain("No vehicle heard yet");
  expect(row([heard(3)])).toContain("New vehicle seen");
  expect(row([heard(3), heard(4)])).toContain("2 new vehicles seen");
  expect(row([heard(3)])).not.toContain("No vehicle heard yet");
});

it("still says so for one hidden in the Fleet list: it is heard all the same", () => {
  expect(row([heard(3)], [candidateKey(heard(3))])).toContain("New vehicle seen");
});

it("names the vehicle a link is the second one to, instead of saying nothing was heard", () => {
  const second = row([], [], [{ sysid: 1, link: url }]);
  expect(second).toContain("Second link to Vehicle 1");
  expect(second).not.toContain("No vehicle heard yet");
  expect(second).toContain("bg-ok");
  expect(row([], [], [{ sysid: 1, link: "udpin:0.0.0.0:14550" }])).toContain("No vehicle heard yet");
});
