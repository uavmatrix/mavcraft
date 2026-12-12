import { describe, expect, it } from "vitest";
import { DRAWER_DOCS, drawerDocUrl } from "./docs";

describe("drawer guide links", () => {
  it("point every link at the MavCraft guide over https", () => {
    for (const url of Object.values(DRAWER_DOCS)) {
      expect(url).toMatch(/^https:\/\/docs\.uavmatrix\.com\/mavcraft\//);
    }
  });

  it("returns undefined for a drawer with no guide page", () => {
    expect(drawerDocUrl("logs")).toBeUndefined();
    expect(drawerDocUrl("vehicle")).toContain("/settings#vehicle");
  });
});
