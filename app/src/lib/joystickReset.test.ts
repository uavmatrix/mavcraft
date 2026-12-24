import { beforeEach, expect, it, vi } from "vitest";
import { joy, resetProfile, type Profile } from "./joystick";

const page = import.meta.glob<string>("../views/setup/JoystickPage.tsx", { query: "?raw", import: "default", eager: true });

beforeEach(() => vi.restoreAllMocks());

it("gives back the device's defaults once the engine has filled them in", async () => {
  const empty = { name: "", rate_hz: 25 } as Profile;
  const pad = { name: "Pad", rate_hz: 25 } as Profile;
  const forget = vi.spyOn(joy, "deleteProfile").mockResolvedValue();
  const read = vi.spyOn(joy, "profile").mockResolvedValueOnce(empty).mockResolvedValueOnce(empty).mockResolvedValue(pad);
  expect(await resetProfile("pad")).toBe(pad);
  expect(forget).toHaveBeenCalledExactlyOnceWith("pad");
  expect(read).toHaveBeenCalledTimes(3);
});

// The page kept the old values, and its next edit saved them all again.
it("is what Reset to defaults shows on the page", () => {
  const src = Object.values(page)[0];
  expect(src).toMatch(/run\(resetProfile\(key\), "joystick\.resetDone"\);\s*if \(p && shown\.current === key\) setProfile\(p\);/);
  expect(src).toContain("onClick={() => void reset()}");
});
