import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn(async () => {}), ask: () => {} }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, cb: () => void) => {
    if (name === "quit-asked") tauri.ask = cb;
    return () => {};
  },
}));
vi.mock("./vehicleInvoke", () => ({ invoke: tauri.invoke }));

import { startQuitQuestion } from "./quit";
import { answer, useConfirm } from "./safety";

const sent = () => (tauri.invoke.mock.calls as unknown as [string][]).map((c) => c[0]);
let dialog: object | null;

beforeEach(async () => {
  vi.useFakeTimers();
  tauri.invoke.mockClear();
  dialog = {};
  vi.stubGlobal("document", { querySelector: () => dialog });
  await startQuitQuestion();
});
afterEach(() => {
  answer(false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("closes only after a yes", async () => {
  tauri.ask();
  expect(useConfirm.getState().pending?.key).toBe("quitArmed");
  await vi.advanceTimersByTimeAsync(200);
  expect(sent()).toEqual(["quit_question_shown"]);
  answer(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(sent()).toContain("quit_confirmed");
});

it("a question cancelled at once was still shown, so the next close asks again", async () => {
  tauri.ask();
  answer(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(sent()).toEqual(["quit_question_shown"]);
});

it("doesn't say the question is shown when the page has no dialog", async () => {
  dialog = null;
  tauri.ask();
  await vi.advanceTimersByTimeAsync(500);
  expect(sent()).toEqual([]);
});
