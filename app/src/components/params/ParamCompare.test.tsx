import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../i18n";
import { parseParamFile } from "../../lib/paramFile";
import { ParamCompare } from "./ParamCompare";

const page = (vehicle: Record<string, number>) =>
  renderToStaticMarkup(
    <ParamCompare
      fileName="backup.param"
      file={parseParamFile("BATT_MONITOR,4\nBATT_LOW_VOLT,14.4")}
      params={Object.fromEntries(Object.entries(vehicle).map(([name, value], index) => [name, { name, value, ptype: 9, index }]))}
      docs={null}
      docOf={() => undefined}
      firmware="ardupilot"
      canWrite
      fmt={String}
      onClose={() => {}}
    />,
  );

it("never says the vehicle has every value while some are only in the file", () => {
  const all = "The vehicle already has every value in this file";
  expect(page({ BATT_MONITOR: 4, BATT_LOW_VOLT: 14.4 })).toContain(all);
  const left = page({ BATT_MONITOR: 4 });
  expect(left).not.toContain(all);
  expect(left).toMatch(/were not written.*BATT_LOW_VOLT/);
});
