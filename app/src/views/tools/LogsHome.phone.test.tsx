// On a phone the log list has no room for a file name beside the vehicle's, or for
// a column that holds the buttons of one row: both cut the vehicle to one letter.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../i18n";
import { useLibrary, useLibraryPrefs, type LibraryFile, type LogSummary } from "../../lib/logLibrary";

const size = vi.hoisted(() => ({ phone: true }));
vi.mock("../../lib/platform", async (load) => Object.defineProperty({ ...(await load<object>()) }, "isPhone", { get: () => size.phone, enumerable: true }));
const { LogsHome, RowActions } = await import("./LogsHome");

const log = { path: "/logs/2026-12-30_16-59-00.tlog", name: "2026-12-30_16-59-00.tlog", kind: "tlog", size: 4e6, modified_us: 1.7e15, start_us: 1.7e15, duration_s: 164, bookmarks: 0, kept: false, side_bytes: 0 } as LibraryFile;
const summary = { format: "tlog", firmware: "ArduCopter V4.7.3", vehicle: "copter", duration_s: 164, flight_s: 69, start_utc_us: null, distance_m: 0, max_alt_m: 0, track: [], report: "good", worst: null } as unknown as LogSummary;

function row(phone: boolean, known: LogSummary | false = summary) {
  size.phone = phone;
  // The server render reads a store's first state: change that one.
  Object.assign(useLibraryPrefs.getInitialState(), { view: "table", filter: "all" });
  Object.assign(useLibrary.getInitialState(), { files: [log], summaries: { [log.path]: known } });
  const html = renderToStaticMarkup(<LogsHome />);
  return html.slice(html.indexOf("<table"), html.indexOf("</table>"));
}

describe("the log list", () => {
  it("leaves the room to the vehicle's name on a phone", () => {
    const html = row(true);
    expect(html).toContain("ArduCopter V4.7.3");
    expect(html).not.toContain(`${log.name}</span>`);
    expect(html).not.toMatch(/w-\[(200|230)px\]|max-w-\[45%\]/);
  });
  it("names the file on a phone where the log doesn't tell the vehicle", () => expect(row(true, false)).toContain(`${log.name}</span>`));
  it("has the buttons over the end of the tapped row on a phone", () => {
    size.phone = true;
    const cell = (on: boolean) => renderToStaticMarkup(<RowActions f={log} live={false} on={on} />);
    expect(cell(true)).toContain("Review");
    expect(cell(false)).not.toContain("Review");
  });
  it("has the file name and the buttons in every row on a computer", () => {
    const html = row(false);
    expect(html).toContain("ArduCopter V4.7.3");
    expect(html).toContain(`${log.name}</span>`);
    expect(html).toContain("Review");
  });
});
