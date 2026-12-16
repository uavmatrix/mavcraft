// Connects surveys to plan import: an imported polygon can become a grid
// survey's area, and an imported line a corridor. Imported for its side
// effects by the Plan view.
import { useGeo } from "./geofence";
import { registerImportTarget } from "./planImport";
import { startSurvey } from "./surveyState";
import type { SurveyKind } from "./survey";

const asSurvey = (kind: SurveyKind) => (pts: { lat: number; lon: number }[]) => {
  // Surveys live in the mission layer (fence and rally editing put them away).
  useGeo.getState().set({ layer: "mission" });
  startSurvey(kind, pts.map(({ lat, lon }) => ({ lat, lon })));
};

registerImportTarget({ id: "survey", labelKey: "survey.useAsArea", accepts: "polygon", use: asSurvey("grid") });
registerImportTarget({ id: "corridor", labelKey: "survey.useAsCorridor", accepts: "line", use: asSurvey("corridor") });
