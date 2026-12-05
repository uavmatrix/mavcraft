// A small Lua tokenizer for the script editor: keywords, strings (including
// long brackets), comments, numbers and ArduPilot's scripting bindings. Enough
// to colour a few hundred lines on every keystroke without an editor library.

export type TokenKind = "kw" | "str" | "com" | "num" | "api" | "fn" | "op" | "txt";
export interface Token {
  kind: TokenKind;
  text: string;
}

const KEYWORDS = new Set([
  "and", "break", "do", "else", "elseif", "end", "false", "for", "function", "goto", "if", "in",
  "local", "nil", "not", "or", "repeat", "return", "then", "true", "until", "while",
]);

/** Globals that ArduPilot's scripting binds (plus Lua's own library tables). */
const API = new Set([
  "ahrs", "arming", "baro", "battery", "camera", "esc_telem", "fence", "gcs", "gps", "ins", "logger",
  "mission", "motors", "mount", "notify", "param", "periph", "rc", "relay", "rangefinder", "rtc",
  "serial", "servo", "SRV_Channels", "terrain", "vehicle", "follow", "precland", "scripting", "networking",
  "Location", "Vector3f", "Vector2f", "Quaternion", "Parameter", "CANFrame", "millis", "micros", "mavlink",
  "math", "string", "table", "io", "os", "utf8", "print", "pairs", "ipairs", "tostring", "tonumber",
  "type", "error", "assert", "pcall", "select", "require", "setmetatable", "getmetatable",
]);

const LONG_OPEN = /^\[(=*)\[/;

/** Split Lua source into coloured tokens. Never throws; unknown text is `txt`. */
export function tokenizeLua(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = src.length;
  const push = (kind: TokenKind, text: string) => {
    const last = out[out.length - 1];
    if (last && last.kind === kind && (kind === "txt" || kind === "op")) last.text += text;
    else out.push({ kind, text });
  };
  const longEnd = (from: number, eq: string) => {
    const close = `]${eq}]`;
    const j = src.indexOf(close, from);
    return j < 0 ? n : j + close.length;
  };
  while (i < n) {
    const c = src[i];
    // comments
    if (c === "-" && src[i + 1] === "-") {
      const m = LONG_OPEN.exec(src.slice(i + 2, i + 2 + 64));
      const end = m ? longEnd(i + 2 + m[0].length, m[1]) : (() => {
        const j = src.indexOf("\n", i);
        return j < 0 ? n : j;
      })();
      push("com", src.slice(i, end));
      i = end;
      continue;
    }
    // long strings
    if (c === "[") {
      const m = LONG_OPEN.exec(src.slice(i, i + 64));
      if (m) {
        const end = longEnd(i + m[0].length, m[1]);
        push("str", src.slice(i, end));
        i = end;
        continue;
      }
    }
    // quoted strings
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      j = Math.min(n, j + 1);
      push("str", src.slice(i, j));
      i = j;
      continue;
    }
    // numbers (decimal, hex, exponents)
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(0[xX][0-9a-fA-F.]+([pP][+-]?\d+)?|\d*\.?\d+([eE][+-]?\d+)?)/.exec(src.slice(i, i + 64));
      const len = m ? m[0].length : 1;
      push("num", src.slice(i, i + len));
      i += len;
      continue;
    }
    // names
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      const w = src.slice(i, j);
      const prev = out[out.length - 1];
      const afterDot = prev && prev.text.endsWith(".") && !prev.text.endsWith("..");
      let k = j;
      while (k < n && (src[k] === " " || src[k] === "\t")) k++;
      if (KEYWORDS.has(w)) push("kw", w);
      else if (!afterDot && API.has(w)) push("api", w);
      else if (src[k] === "(" || ((src[k] === '"' || src[k] === "{") && afterDot)) push("fn", w);
      else push("txt", w);
      i = j;
      continue;
    }
    if (/[+\-*/%^#=<>~:;,.(){}[\]&|]/.test(c)) {
      push("op", c);
      i++;
      continue;
    }
    push("txt", c);
    i++;
  }
  return out;
}

/** Tailwind classes per token kind, tuned for the dark and light themes. */
export const TOKEN_CLASS: Record<TokenKind, string> = {
  kw: "text-[#c678dd] dark:text-[#d7a5ff]",
  str: "text-[#3f8f3f] dark:text-[#98c379]",
  com: "text-dim italic",
  num: "text-[#b5651d] dark:text-[#e5a96b]",
  api: "text-primary",
  fn: "text-[#2b6cb0] dark:text-[#7cb7ff]",
  op: "text-muted",
  txt: "",
};
