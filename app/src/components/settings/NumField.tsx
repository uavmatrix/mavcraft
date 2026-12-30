import { useState } from "react";

/**
 * What a NumField commits when it loses focus, or null for nothing. `typed` is
 * null for a box that was only visited: it shows a rounded value (394 ft for
 * 120 m), and committing that back would move the setting a little. The same
 * number typed is meant, and is committed. Empty or invalid text keeps the
 * saved value.
 */
export function numFieldValue(typed: string | null, value: number, min: number, max?: number): number | null {
  const v = Number(typed);
  if (typed === null || typed.trim() === "" || !isFinite(v)) return null;
  const c = Math.max(min, max !== undefined ? Math.min(max, v) : v);
  return c !== value ? c : null;
}

/** What a `live` NumField commits while it is typed: only a number that needs no correcting. */
export function whileTyping(typed: string, value: number, min: number, max?: number): number | null {
  const c = numFieldValue(typed, value, min, max);
  return c === Number(typed) ? c : null;
}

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
  testId,
  live,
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
  testId?: string;
  /** Also commits a number in range while it is typed, for a button beside it that waits for a change. */
  live?: boolean;
}) {
  const shown = String(+value.toFixed(digits));
  // What is being typed; null shows what is saved, also when a commit is rounded
  // back to the same value (port 8554.4 → 8554).
  const [typed, setTyped] = useState<string | null>(null);
  const commit = () => {
    const c = numFieldValue(typed, value, min, max);
    if (c !== null) onCommit(c);
    setTyped(null);
  };
  return (
    <>
      <input
        className={`input ${width} num text-end`}
        type="number"
        data-testid={testId}
        step={step}
        min={min}
        max={max}
        disabled={disabled}
        value={typed ?? shown}
        onChange={(e) => {
          setTyped(e.target.value);
          const c = live ? whileTyping(e.target.value, value, min, max) : null;
          if (c !== null) onCommit(c);
        }}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {unit !== undefined && <span className="text-xs text-dim w-9">{unit}</span>}
    </>
  );
}
