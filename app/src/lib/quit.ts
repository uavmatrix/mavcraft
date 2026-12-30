// Closing the main window while a vehicle is armed: the core holds the window
// open and asks for the question here (src-tauri/src/quit.rs).
import { listen } from "@tauri-apps/api/event";
import { invoke } from "./vehicleInvoke";
import { guarded } from "./safety";

/** Main window: show the question when it is asked to close. */
export async function startQuitQuestion(): Promise<void> {
  await listen("quit-asked", () => {
    void guarded({ kind: "quit" }, true, () => invoke("quit_confirmed"));
    // Only once it is really on screen: a page that can't show it closes on the next click.
    setTimeout(() => {
      if (document.querySelector("[role=alertdialog]")) void invoke("quit_question_shown");
    }, 200);
  });
}
