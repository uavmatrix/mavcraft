import { describe, expect, it } from "vitest";
import { setAttr, setStyle, setText } from "./domWrite";

describe("domWrite", () => {
  it("writes text only when it changes", () => {
    let writes = 0;
    let text: string | null = "";
    const el = {
      get textContent() {
        return text;
      },
      set textContent(v: string | null) {
        writes++;
        text = v;
      },
    };
    setText(el, "1.0");
    setText(el, "1.0");
    setText(el, "1.0");
    expect(writes).toBe(1);
    setText(el, "1.1");
    expect(writes).toBe(2);
    expect(text).toBe("1.1");
  });

  it("keeps styles and attributes apart per element", () => {
    const writes: string[] = [];
    const style = new Proxy({} as CSSStyleDeclaration, {
      set(_t, p, v) {
        writes.push(`${String(p)}=${v}`);
        return true;
      },
    });
    const a = { style, setAttribute: (n: string, v: string) => writes.push(`${n}:${v}`) };
    const b = { style, setAttribute: (n: string, v: string) => writes.push(`b ${n}:${v}`) };
    setStyle(a, "color", "red");
    setStyle(a, "color", "red");
    setStyle(a, "fill", "red");
    setAttr(a, "d", "M0");
    setAttr(a, "d", "M0");
    setAttr(b, "d", "M0");
    expect(writes).toEqual(["color=red", "fill=red", "d:M0", "b d:M0"]);
  });
});
