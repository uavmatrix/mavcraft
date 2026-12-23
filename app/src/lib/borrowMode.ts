// A flight mode a Setup page needs for a bench check: the vehicle is held,
// switched, and put back in the mode it was in when the page closes, also
// when it closes while a question, the hold or a switch is still on its way.
import { changeMode } from "./armFirst";
import { waitsForArming } from "./armIntent";
import { shownSysid } from "./fleet";
import { beginOnVehicle, stopThenRelease, useHold, type HoldKind } from "./setupVehicle";
import { useApp } from "./store";

/** The mode this page put the vehicle in and the one to go back to. */
interface Borrowed {
  sysid: number;
  from: string;
  now: string;
}

/** How long the vehicle's next heartbeats may take to show the mode it accepted, ms. */
const SHOWN_MS = 3000;

/** Until the vehicle says it is in `mode`; false when it doesn't in time. */
async function shows(mode: string): Promise<boolean> {
  const end = Date.now() + SHOWN_MS;
  while (useApp.getState().t?.mode !== mode) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

export function borrowMode(kind: HoldKind) {
  let borrowed: Borrowed | null = null;
  let closed = false;
  let pending: Promise<void> | null = null;

  const release = () => stopThenRelease(kind, async () => {});
  const go = async (mode: string) => {
    if (useApp.getState().t?.armed !== false) return;
    if (!useHold.getState().held?.kinds.includes(kind) && !(await beginOnVehicle(kind))) return;
    if (closed) return;
    const t = useApp.getState().t;
    const sysid = shownSysid();
    if (!t || sysid === null) return release();
    const from = borrowed?.sysid === sysid ? borrowed.from : t.mode;
    if (await changeMode(mode)) borrowed = { sysid, from, now: mode };
    else if (!borrowed) release();
  };

  const giveBack = async () => {
    const b = borrowed;
    if (!b || b.from === b.now) return;
    // Only while it is still on the bench in the mode this page chose: the pilot's own change stays.
    if (!(await shows(b.now))) return;
    const t = useApp.getState().t;
    if (!t || t.armed || shownSysid() !== b.sysid) return;
    // AUTO and TAKEOFF would ask to arm the plane: it stays in the mode of the check instead.
    if (!waitsForArming(useApp.getState().profile?.commands, b.from)) await changeMode(b.from);
  };

  return {
    /** Switch to `mode`; one switch at a time. */
    switchTo(mode: string): Promise<void> {
      if (closed) return Promise.resolve();
      pending ??= go(mode).finally(() => (pending = null));
      return pending;
    },
    /** The page closed: finish what is on its way, then the first mode back and let the vehicle go. */
    async close() {
      closed = true;
      await pending?.catch(() => {});
      stopThenRelease(kind, giveBack);
    },
  };
}
