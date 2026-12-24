import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { ParamsView } from "./ParamsView";
import { LogsHome } from "./tools/LogsHome";
import { Header } from "./tools/common";

// In a small window or with larger text the buttons don't fit on one line:
// the last one (Write, Recording) must go below, not out of the window.
it.each([
  ["Params", () => <ParamsView />, "Write 0 changes"],
  ["Logs", () => <LogsHome />, "Recording"],
  ["a tool's header", () => <Header title="Shell"><button>Copy all</button></Header>, "Copy all"],
])("the buttons of %s start a second line when they don't fit", (_name, page, last) => {
  const bar = renderToStaticMarkup(page()).match(/<div class="[^"]*"[^>]*data-toolbar[^>]*>[\s\S]*/)?.[0] ?? "";
  expect(bar).toMatch(/^<div class="flex flex-wrap /);
  expect(bar).toContain(last);
});
