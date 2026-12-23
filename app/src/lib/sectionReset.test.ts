import { describe, expect, it } from "vitest";
import { diffFrom, pickKeys } from "./sectionReset";

describe("section reset", () => {
  const defaults = { on: true, km: 50, fields: ["a", "b"], theme: null as string | null, key: "" };

  it("finds what a reset changes, and the old values an undo writes back", () => {
    const now = { ...defaults, km: 100, fields: ["b"], key: "secret" };
    const to = pickKeys(defaults, ["on", "km", "fields"]);
    const old = diffFrom(now, to);
    expect(old).toEqual({ km: 100, fields: ["b"] });
    const reset = { ...now, ...to };
    expect(reset).toEqual({ ...defaults, key: "secret" });
    expect(diffFrom(reset, to)).toEqual({});
    expect({ ...reset, ...old }).toEqual(now);
  });

  it("takes an unset value and null as the same", () => {
    expect(diffFrom({ theme: undefined } as { theme?: string | null }, { theme: null })).toEqual({});
  });
});
