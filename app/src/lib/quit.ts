// Closing the main window while a vehicle is armed: the core holds the window
// open and asks for the question here (src-tauri/src/quit.rs).
import { listen } from "@tauri-apps/api/event";
import { invoke } from "./vehicleInvoke";
import { guarded, useConfirm } from "./safety";

/** Main window: show the question when it is asked to close. */
export async function startQuitQuestion(): Promise<void> {
  await listen("quit-asked", () => {
    // Shown, or answered before the check below: the next click on close asks again.
    const shown = () => void invoke("quit_question_shown");
    void guarded({ kind: "quit" }, true, () => invoke("quit_confirmed")).then((yes) => yes || shown());
    // Only once it is really on screen: a page that can't show it closes on the next click.
    setTimeout(() => {
      if (useConfirm.getState().pending?.key === "quitArmed" && document.querySelector("[role=alertdialog]")) shown();
    }, 200);
  });
}
