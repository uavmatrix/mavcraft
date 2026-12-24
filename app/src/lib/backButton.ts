// Android's Back button (or swipe): one step back in the app. It closes what
// is open on top, then goes back to the Fly view, and leaves the app only when
// pressed twice there. Without this, one Back anywhere put the whole app away,
// also with a dialog or a drawer open.
import { onBackButtonPress } from "@tauri-apps/api/app";
import type { PluginListener } from "@tauri-apps/api/core";
import i18n from "../i18n";
import { goView } from "./calCancel";
import { inTauri } from "./core";
import { isIOS, isMobile } from "./platform";
import { useApp } from "./store";

/** How long the second press that leaves the app is waited for. */
const LEAVE_MS = 3000;

/** Dialogs and menus with a backdrop: they stay when they can't be closed now, and Back does nothing else then. */
const OVER = '.fixed.inset-0, [aria-modal="true"], [data-modal]';
/** Everything else that opens over a view and closes with Escape. */
const OPEN = `${OVER}, [role="dialog"], [role="menu"], [data-video-menu], [aria-expanded="true"][data-strip]`;

/** What a press does, given what is open. `closed`: Escape closed something. */
export function backStep(s: { closed: boolean; over: boolean; drawer: boolean; messages: boolean; view: string }): "stay" | "drawer" | "messages" | "fly" | "leave" {
  if (s.closed || s.over) return "stay";
  if (s.drawer) return "drawer";
  if (s.view !== "fly") return "fly";
  return s.messages ? "messages" : "leave";
}

/** Escape to what is on top, the way a keyboard would send it. True when that closed something. */
async function escapeTop(): Promise<boolean> {
  const before = [...document.querySelectorAll<HTMLElement>(OPEN)];
  const top = before[before.length - 1];
  if (!top) return false;
  const focus = document.activeElement;
  (focus && top.contains(focus) ? focus : top).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 50));
  return before.some((el) => !el.isConnected) || before.length !== document.querySelectorAll(OPEN).length;
}

let listener: PluginListener | null = null;

/** One press of Back. */
export async function onBack() {
  const closed = await escapeTop();
  const s = useApp.getState();
  const step = backStep({
    closed,
    over: !!document.querySelector(OVER),
    drawer: !!(s.drawer || s.appDrawer),
    messages: s.view === "fly" && s.settings.logOpen,
    view: s.view,
  });
  if (step === "drawer") s.set({ drawer: null, appDrawer: null });
  else if (step === "messages") s.setSettings({ logOpen: false });
  else if (step === "fly") void goView("fly");
  else if (step === "leave") {
    // Android's own Back takes over for the next press: it puts the app away.
    await listener?.unregister();
    listener = null;
    s.toast("info", i18n.t("nav.backAgain"));
    setTimeout(() => void listen(), LEAVE_MS);
  }
}

async function listen() {
  listener ??= await onBackButtonPress(() => void onBack());
}

export function startBackButton() {
  if (!inTauri || !isMobile || isIOS) return;
  void listen().catch((e) => console.error("back button:", e));
}
