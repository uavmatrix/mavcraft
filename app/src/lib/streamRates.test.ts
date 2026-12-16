import { describe, expect, it } from "vitest";
import { RATES_LORA, RATES_LOW, estimateBytes } from "./streamRates";

describe("link presets", () => {
  it("LoRa fits a few hundred bytes a second and still sends position", () => {
    expect(estimateBytes(RATES_LORA)).toBeLessThan(250);
    expect(estimateBytes(RATES_LORA)).toBeLessThan(estimateBytes(RATES_LOW));
    expect(RATES_LORA.position).toBeGreaterThanOrEqual(1);
    expect(RATES_LORA.status).toBeGreaterThan(0);
  });
});
