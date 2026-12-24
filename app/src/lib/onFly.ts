// The HUD panel and the camera cards are on the Fly view, behind the Start
// screen while no drone has been heard. Go there first, so that showing a
// camera always shows it.
import { goView } from "./calCancel";
import { useStart } from "./startScreen";
import { useApp } from "./store";

export async function onFly(show: () => Promise<void>) {
  if (useApp.getState().view !== "fly" && !(await goView("fly"))) return;
  useStart.setState({ left: true });
  await show();
}
