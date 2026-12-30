// Android keeps the app's folder away from every file manager: no button there
// may offer to show it, or a tap does nothing at all.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { canShowFolder } from "../lib/device";
import { useDiag, type DiagStatus } from "../lib/diag";
import { useLibraryPrefs } from "../lib/logLibrary";

const device = vi.hoisted(() => ({ folders: true }));
vi.mock("../lib/device", async (load) => {
  const real = await load<typeof import("../lib/device")>();
  return Object.defineProperty({ ...real }, "showsFolders", { get: () => device.folders, enumerable: true });
});
const { LogsHome } = await import("../views/tools/LogsHome");
const { LogsDrawer } = await import("./LogsDrawer");
const { DiagnosticsSection } = await import("./DiagnosticsSection");

/** How many open folder icons are on the Logs page with its settings open, in the Logs drawer and in Diagnostics. */
function folderButtons(folders: boolean) {
  device.folders = folders;
  // The server render reads a store's first state: change that one.
  Object.assign(useLibraryPrefs.getInitialState(), { settingsOpen: true });
  useDiag.getInitialState().status = { log_dir: "/data/logs", warnings: 0, errors: 0 } as DiagStatus;
  const html = [<LogsHome />, <LogsDrawer />, <DiagnosticsSection />].map((el) => renderToStaticMarkup(el)).join("");
  expect(html).toContain("Telemetry log");
  return html.match(/lucide-folder-open/g)?.length ?? 0;
}

const sources = import.meta.glob(["../**/*.tsx", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("buttons that show a folder", () => {
  it("all ask first whether this device can show one", () => {
    // Every button, also the ones that only show with a log, a download or a mission.
    const unasked = Object.entries(sources).flatMap(([file, text]) =>
      [...text.matchAll(/\b(openFolder|reveal)\(/g)].filter((m) => !text.slice(Math.max(0, m.index - 260), m.index).includes("showsFolders")).map(() => file),
    );
    expect(unasked).toEqual([]);
    expect(Object.values(sources).join().match(/\b(openFolder|reveal)\(/g)?.length).toBeGreaterThan(8);
  });
  // The two that stay open a log file, which a phone answers with a message.
  it("are left out where nothing can open it", () => expect(folderButtons(false)).toBe(2));
  it("are there on a computer", () => expect(folderButtons(true)).toBe(6));
  it("know Android from a computer and from an iPhone, which has the Files app", () => {
    expect(canShowFolder("Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36", 5)).toBe(false);
    expect(canShowFolder("Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)", 5)).toBe(true);
    expect(canShowFolder("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36", 0)).toBe(true);
    expect(canShowFolder("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", 0)).toBe(true);
  });
});
