import { describe, expect, it } from "vitest";
import { tokenizeLua } from "./luaHighlight";

describe("Lua highlighting", () => {
  it("keeps every character", () => {
    const src = "local x = [[long\nstring]] -- c\n--[==[ block\n]==] gcs:send_text(6, 'hi\\'') return 0x1F + 1.5e3";
    expect(tokenizeLua(src).map((t) => t.text).join("")).toBe(src);
  });
  it("colours keywords, strings, comments, numbers and bindings", () => {
    const kinds = Object.fromEntries(tokenizeLua("local n = 42 -- note\ngcs:send_text(6, \"x\")").filter((t) => t.kind !== "txt" && t.kind !== "op").map((t) => [t.text.trim(), t.kind]));
    expect(kinds).toMatchObject({ local: "kw", "42": "num", "-- note": "com", gcs: "api", send_text: "fn", '"x"': "str" });
  });
  it("survives unterminated strings and comments", () => {
    expect(tokenizeLua("x = 'open\ny = [[never").map((t) => t.text).join("")).toBe("x = 'open\ny = [[never");
  });
});
