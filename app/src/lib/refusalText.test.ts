import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, isCoreError: (e: unknown) => typeof e === "object" && e !== null && "code" in e, onCoreEvent: vi.fn(), subscribeTelemetry: vi.fn() }));

import { errorText } from "./actions";

describe("refusals", () => {
  it("shows the vehicle's own reason", () => {
    expect(errorText({ code: "rejected", detail: "Mode change to RTL failed: requires position" })).toBe(
      "The vehicle refused: Mode change to RTL failed: requires position",
    );
  });

  it("puts a bare result in plain words", () => {
    expect(errorText({ code: "rejected", detail: "MAV_RESULT_TEMPORARILY_REJECTED" })).toMatch(/busy/);
    expect(errorText({ code: "rejected", detail: "MAV_RESULT_UNSUPPORTED" })).toMatch(/does not support/);
    expect(errorText({ code: "rejected", detail: "MAV_RESULT_SOMETHING_NEW" })).toBe("The vehicle refused");
    expect(errorText({ code: "rejected" })).toBe("The vehicle refused");
  });
});
