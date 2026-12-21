// A light Lua editor: a transparent textarea over a highlighted copy of the
// same text, in one grid cell so they always line up and scroll together.
// Native undo, selection and IME keep working; Tab indents, Ctrl/Cmd+S saves.
import { forwardRef, useImperativeHandle, useMemo, useRef } from "react";
import { tokenizeLua, TOKEN_CLASS } from "../lib/luaHighlight";
import { shortcutKey } from "../lib/windowKeys";

export interface LuaEditorHandle {
  /** Put the caret on a 1-based line and scroll it into view. */
  goToLine: (line: number) => void;
}

interface Props {
  value: string;
  onChange: (text: string) => void;
  onSave?: () => void;
  /** 1-based line to mark as failing. */
  errorLine?: number | null;
  readOnly?: boolean;
  label?: string;
}

const LINE_H = 19;
const PAD_Y = 8;

export const LuaEditor = forwardRef<LuaEditorHandle, Props>(function LuaEditor({ value, onChange, onSave, errorLine, readOnly, label }, ref) {
  const area = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const tokens = useMemo(() => tokenizeLua(value), [value]);
  const lines = useMemo(() => value.split("\n").length, [value]);

  useImperativeHandle(ref, () => ({
    goToLine(line: number) {
      const el = area.current;
      const box = scroller.current;
      if (!el || !box) return;
      const rows = value.split("\n");
      const n = Math.min(Math.max(1, line), rows.length);
      let pos = 0;
      for (let i = 0; i < n - 1; i++) pos += rows[i].length + 1;
      el.focus({ preventScroll: true });
      el.setSelectionRange(pos, pos + rows[n - 1].length);
      box.scrollTop = Math.max(0, (n - 1) * LINE_H + PAD_Y - box.clientHeight / 3);
    },
  }));

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && shortcutKey(e) === "s") {
      e.preventDefault();
      onSave?.();
      return;
    }
    if (e.key === "Tab" && !readOnly) {
      e.preventDefault();
      const el = e.currentTarget;
      const { selectionStart: a, selectionEnd: b } = el;
      // Indent or outdent every selected line; a plain Tab inserts two spaces.
      const lineStart = value.lastIndexOf("\n", a - 1) + 1;
      if (a === b && !e.shiftKey) {
        document.execCommand("insertText", false, "  ");
        return;
      }
      const block = value.slice(lineStart, b);
      const next = e.shiftKey ? block.replace(/^ {1,2}/gm, "") : block.replace(/^/gm, "  ");
      el.setSelectionRange(lineStart, b);
      document.execCommand("insertText", false, next);
      el.setSelectionRange(lineStart, lineStart + next.length);
    }
  };

  return (
    <div ref={scroller} className="h-full overflow-auto bg-panel font-mono text-[12px]" style={{ lineHeight: `${LINE_H}px`, fontVariantLigatures: "none" }}>
      <div className="flex min-h-full min-w-max">
        <div className="sticky start-0 z-10 select-none text-end text-dim/70 bg-panel border-e border-line px-2 min-w-[42px]" style={{ paddingTop: PAD_Y, paddingBottom: PAD_Y }} aria-hidden>
          {Array.from({ length: lines }, (_, i) => (
            <div key={i} className={i + 1 === errorLine ? "text-bad font-semibold" : undefined}>
              {i + 1}
            </div>
          ))}
        </div>
        <div className="relative grid flex-1">
          {errorLine ? <div className="absolute start-0 end-0 bg-bad/10 border-y border-bad/30 pointer-events-none" style={{ top: PAD_Y + (errorLine - 1) * LINE_H, height: LINE_H }} /> : null}
          <pre aria-hidden className="relative [grid-area:1/1] m-0 px-3 whitespace-pre pointer-events-none" style={{ paddingTop: PAD_Y, paddingBottom: PAD_Y }}>
            {tokens.map((t, i) =>
              TOKEN_CLASS[t.kind] ? (
                <span key={i} className={TOKEN_CLASS[t.kind]}>
                  {t.text}
                </span>
              ) : (
                t.text
              ),
            )}
            {"\n "}
          </pre>
          <textarea
            ref={area}
            aria-label={label}
            value={value}
            readOnly={readOnly}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            wrap="off"
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={onKeyDown}
            className="relative [grid-area:1/1] m-0 px-3 resize-none overflow-hidden bg-transparent text-transparent caret-fg outline-none whitespace-pre selection:bg-primary/30 font-mono text-[12px]"
            style={{ lineHeight: `${LINE_H}px`, paddingTop: PAD_Y, paddingBottom: PAD_Y, fontVariantLigatures: "none" }}
          />
        </div>
      </div>
    </div>
  );
});
