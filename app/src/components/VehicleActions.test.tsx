import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { FoldScope } from "./Fold";
import { VehicleActions } from "./VehicleActions";

const drawer = () =>
  renderToStaticMarkup(
    <FoldScope.Provider value="vehicle">
      <VehicleActions />
    </FoldScope.Provider>,
  );

describe("Vehicle drawer sections", () => {
  // Flight modes are a flight control: folding them away by default meant an
  // extra tap to change mode (and the app smoke test could not find Guided).
  it("opens Actions and Flight modes by default, folds the rest", () => {
    const html = drawer();
    const open = (id: string) => new RegExp(`data-fold="vehicle\\.${id}" data-open="true"`).test(html);
    expect(open("actions")).toBe(true);
    expect(open("modes")).toBe(true);
    expect(open("health")).toBe(false);
    expect(open("setup")).toBe(false);
  });
});
