// Connects surveys to plan import: an imported polygon can become a grid
// survey's area, and an imported line a corridor. Imported for its side
// effects by the Plan view.
import type { LatLon } from "./core";
import { useGeo } from "./geofence";
import { registerImportTarget } from "./planImport";
import { startSurvey } from "./surveyState";
import type { SurveyKind } from "./survey";

const asSurvey = (kind: SurveyKind) => (pts: LatLon[], holes?: LatLon[][]) => {
  // Surveys live in the mission layer (fence and rally editing put them away).
  useGeo.getState().set({ layer: "mission" });
  startSurvey(kind, pts, holes);
};

registerImportTarget({ id: "survey", labelKey: "survey.useAsArea", accepts: "polygon", holes: true, use: asSurvey("grid") });
registerImportTarget({ id: "corridor", labelKey: "survey.useAsCorridor", accepts: "line", use: asSurvey("corridor") });
