// The text of a field that writes one parameter.
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * What a field shows once a write ended: `now` when the operator typed on, or
 * the field is for another parameter meanwhile; else the value the vehicle
 * stored, which need not be the one asked for, or after a failed write the one
 * it had (`shown`).
 */
export function settledText(now: string, asked: string, stored: string | undefined, shown: string, same: boolean): string {
  return same && now === asked ? (stored ?? shown) : now;
}

/**
 * The text of the field for parameter `name`, whose value on the vehicle reads
 * `shown`. `settle` follows a write: `asked` is the text that was sent, `write`
 * resolves to the stored value or undefined when it failed.
 */
export function useFieldText(name: string, shown: string, format: (v: number) => string) {
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [name, shown]);
  const latest = useRef({ name, shown });
  useEffect(() => {
    latest.current = { name, shown };
  });
  const settle = useCallback(
    (asked: string, write: Promise<number | undefined>) =>
      void write.then((v) => {
        const l = latest.current;
        setText((now) => settledText(now, asked, typeof v === "number" ? format(v) : undefined, l.shown, l.name === name));
      }),
    [name, format],
  );
  return { text, setText, settle };
}
