// Saving a key turns the assistant on, so its tab shows; removing one doesn't turn it off.
import { describe, expect, it, vi } from "vitest";

vi.mock("../core", async (orig) => {
  const real = await orig<typeof import("../core")>();
  return { ...real, aiCore: { ...real.aiCore, keySet: vi.fn(async () => "keychain") } };
});

import { saveKey, useAiKeys, useAiPrefs } from "./settings";

describe("AI assistant key", () => {
  it("saving a key turns the assistant on", async () => {
    useAiPrefs.getState().set({ enabled: false });
    await saveKey("anthropic", "sk-test");
    expect(useAiPrefs.getState().enabled).toBe(true);
    expect(useAiKeys.getState().saved.anthropic).toBe(true);
  });

  it("removing a key leaves the switch as it is", async () => {
    useAiPrefs.getState().set({ enabled: true });
    await saveKey("anthropic", "");
    expect(useAiPrefs.getState().enabled).toBe(true);
    expect(useAiKeys.getState().saved.anthropic).toBe(false);
    useAiPrefs.getState().set({ enabled: false });
    await saveKey("anthropic", "  ");
    expect(useAiPrefs.getState().enabled).toBe(false);
  });
});
