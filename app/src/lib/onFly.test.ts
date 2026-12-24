import { beforeEach, describe, expect, it, vi } from "vitest";
import { onFly } from "./onFly";
import { startShown, useStart } from "./startScreen";
import { useApp, type View } from "./store";

const startOn = () => startShown(useApp.getState(), useStart.getState().left, false);

describe("showing a camera", () => {
  beforeEach(() => {
    useApp.setState({ view: "fly", connected: false, vehicleSeen: false, demo: false });
    useStart.setState({ left: false });
  });

  it.each<View>(["fly", "plan", "setup"])("opens the Fly view from %s, not the Start screen", async (view) => {
    useApp.setState({ view });
    const show = vi.fn(async () => {
      expect(useApp.getState().view).toBe("fly");
      expect(startOn()).toBe(false);
    });
    await onFly(show);
    expect(show).toHaveBeenCalledOnce();
  });
});
