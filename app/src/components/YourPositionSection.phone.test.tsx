// "This computer's location" on a phone: its own GPS, which Android only gives
// to an app whose manifest asks for it.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import manifest from "../../src-tauri/gen/android/app/src/main/AndroidManifest.xml?raw";

vi.mock("../lib/platform", async (load) => ({ ...(await load<typeof import("../lib/platform")>()), isMobile: true, isPhone: true }));
vi.mock("../lib/device", async (load) => ({ ...(await load<typeof import("../lib/device")>()), isMobile: true, isPhone: true }));
// Static markup shows a store's first state, not one set later.
vi.mock("../lib/follow", async (load) => {
  const real = await load<typeof import("../lib/follow")>();
  return {
    ...real,
    useFollowPrefs: Object.assign(() => ({ ...real.useFollowPrefs.getState(), source: "device" }), real.useFollowPrefs),
    useDeviceError: (pick: (s: { error: string }) => unknown) => pick({ error: "unavailable" }),
  };
});
const { YourPositionSection } = await import("./YourPositionSection");

describe("your position on a phone", () => {
  it("offers the phone's own location in the words of a phone", () => {
    const html = renderToStaticMarkup(<YourPositionSection />).replaceAll("&#x27;", "'");
    expect(html).toContain("This device's location");
    expect(html).toContain("Uses this device's GPS.");
    expect(html).toContain("Turn on location on this device");
    expect(html).not.toMatch(/computer/);
  });

  it("may ask Android for the location", () => {
    for (const p of ["ACCESS_COARSE_LOCATION", "ACCESS_FINE_LOCATION"]) expect(manifest).toContain(`<uses-permission android:name="android.permission.${p}" />`);
    // Google Play would leave out tablets without GPS otherwise.
    for (const f of ["location", "location.gps"]) expect(manifest).toContain(`<uses-feature android:name="android.hardware.${f}" android:required="false" />`);
  });
});
