// The landing and delivery panels scroll where the map is low (a tablet, a phone, a tall table under it).
// Their insert button sat at the very end of that and was out of sight: the pattern on the map looked like part of the plan, and Write left it out.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../i18n";
import { startDelivery, useDelivery } from "../lib/deliveryState";
import { startLanding, useLanding } from "../lib/landingState";
import { PLAN_VEHICLES } from "../lib/survey";
import { useSurveyPrefs } from "../lib/surveyState";
import { DeliveryPanel } from "./DeliveryPanel";
import { LandingPanel } from "./LandingPanel";

const at = { lat: 48.4, lon: 15.5 };

const vehicle = (id: string) => {
  // The static render reads a store's first state: put there what the tool has now.
  Object.assign(useSurveyPrefs.getInitialState(), { planFor: id });
  return PLAN_VEHICLES.find((x) => x.id === id)!.v;
};

/** What stands in the foot that stays at the bottom while the rest scrolls: the last part of the panel. */
const foot = (el: ReactElement) => renderToStaticMarkup(el).split('<div class="sticky bottom-0')[1] ?? "";

describe("the insert button of the plan's panels", () => {
  it("stays in sight for a landing", () => {
    startLanding(vehicle("ap-plane"), at);
    Object.assign(useLanding.getInitialState(), useLanding.getState());
    expect(foot(<LandingPanel />)).toContain("Insert landing");
  });

  it("stays in sight for a delivery", () => {
    startDelivery(vehicle("ap-copter"), at);
    Object.assign(useDelivery.getInitialState(), useDelivery.getState());
    expect(foot(<DeliveryPanel />)).toContain('data-testid="delivery-insert"');
  });
});
