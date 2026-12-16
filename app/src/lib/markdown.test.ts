import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "./markdown";

describe("markdown", () => {
  it("parses blocks", () => {
    const md = "# Title\n\nSome *text*\nwrapped.\n\n- one\n- two\n\n```\ncode\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n";
    expect(parseMarkdown(md)).toEqual([
      { t: "h", level: 1, text: "Title" },
      { t: "p", text: "Some *text* wrapped." },
      { t: "list", ordered: false, items: ["one", "two"] },
      { t: "code", text: "code" },
      { t: "table", head: ["A", "B"], rows: [["1", "2"]] },
    ]);
  });
  it("parses inline marks and keeps PARAM_NAMES", () => {
    expect(parseInline("Set `SCR_ENABLE` **on**, see [docs](https://x.y) and TERR_BRK_ALT")).toEqual([
      { t: "text", v: "Set " },
      { t: "code", v: "SCR_ENABLE" },
      { t: "text", v: " " },
      { t: "strong", c: [{ t: "text", v: "on" }] },
      { t: "text", v: ", see " },
      { t: "link", href: "https://x.y", c: [{ t: "text", v: "docs" }] },
      { t: "text", v: " and TERR_BRK_ALT" },
    ]);
  });
});
