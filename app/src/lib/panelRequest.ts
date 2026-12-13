// A Control panel button someone outside the Fly view asked for (the
// assistant's "Add to Fly view"). The Fly view's gadget layer picks the
// request up: it adds the button to the named panel, or a new panel, and
// opens the button's editor so the user sees what it does. Nothing here
// sends anything; the button only acts when the user presses it, with its
// usual confirmation.
import { create } from "zustand";
import type { ActionButton } from "./actionButtons";

export interface PanelRequest {
  button: ActionButton;
  /** An open Control panel's gadget id to add it to; absent or gone: a new panel. */
  into?: string;
  /** Heading of a new panel. */
  title?: string;
  /** Who asked (the assistant's card): listed in `added` once the button is really on the Fly view. */
  token?: unknown;
}

interface PanelRequestStore {
  request: PanelRequest | null;
  /** A button whose editor should open once its panel is drawn. */
  edit: string | null;
  /** Tokens of requests the Fly view has carried out. */
  added: unknown[];
}

export const usePanelRequest = create<PanelRequestStore>(() => ({ request: null, edit: null, added: [] }));

/**
 * Take the pending request, once: the caller that gets it adds the button.
 * A second call (React StrictMode replaying an effect) gets null.
 */
export function claimPanelRequest(): PanelRequest | null {
  const req = usePanelRequest.getState().request;
  if (req) usePanelRequest.setState({ request: null });
  return req;
}

/** The Fly view added the requested button: open its editor and tell the asker. */
export function panelRequestDone(req: PanelRequest, buttonId: string) {
  usePanelRequest.setState((s) => ({ edit: buttonId, added: req.token === undefined ? s.added : [...s.added, req.token] }));
}
