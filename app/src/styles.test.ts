// @ts-expect-error node types are not part of the app
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

// A browser centres a <th> whose row has `text-align: start`, so Params, Files and the logs had
// their headings in the middle of the column and the values at its start.
it("lets a table heading follow its row's alignment", () => {
  const base = css.slice(css.indexOf("@layer base"), css.indexOf("\n}\n", css.indexOf("@layer base")));
  expect(base).toMatch(/\n\s*th \{ text-align: inherit; \}/);
});
