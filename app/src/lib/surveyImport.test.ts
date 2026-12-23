import { expect, it } from "vitest";
import { useImportTargets } from "./planImport";
import "./surveyImport";
import { useSurvey } from "./surveyState";

it("flies an imported area around its holes", () => {
  const ring = (d: number) => [{ lat: 60 + d, lon: 10 + d }, { lat: 60 + d, lon: 10.01 - d }, { lat: 60.01 - d, lon: 10.01 - d }];
  const use = (holes?: ReturnType<typeof ring>[]) => useImportTargets.getState().targets.find((t) => t.id === "survey")!.use(ring(0), holes);
  use([ring(0.002)]);
  expect(useSurvey.getState().shape).toMatchObject({ kind: "grid", pts: ring(0), holes: [ring(0.002)] });
  use();
  expect(useSurvey.getState().shape?.holes).toBeUndefined();
});
