import { useEffect, useState } from "react";

/** A number that commits on Enter or blur; empty or invalid snaps back. */
export function NumField({
  value,
  onCommit,
  unit,
  step = 1,
  min = 0,
  max,
  digits = 1,
  disabled,
  width = "w-16",
}: {
  value: number;
  onCommit: (v: number) => void;
  unit?: string;
  step?: number;
  min?: number;
  max?: number;
  digits?: number;
  disabled?: boolean;
  /** Tailwind width class of the box. */
  width?: string;
}) {
  const shown = String(+value.toFixed(digits));
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const v = Number(text);
    // Unchanged text commits nothing: the box shows a rounded value (394 ft
    // for 120 m), and committing that back would move the setting a little.
    if (text === shown || text.trim() === "" || !isFinite(v)) return setText(shown);
    const c = Math.max(min, max !== undefined ? Math.min(max, v) : v);
    if (c !== value) onCommit(c);
    // Show what is saved now: a commit the caller rounds back to the same value
    // (port 8554.4 → 8554) doesn't change `shown`, so the effect wouldn't reset it.
    setText(shown);
  };
  return (
    <>
      <input
        className={`input ${width} num text-end`}
        type="number"
        step={step}
        min={min}
        max={max}
        disabled={disabled}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {unit !== undefined && <span className="text-xs text-dim w-9">{unit}</span>}
    </>
  );
}
