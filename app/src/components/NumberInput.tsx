// A number box that leaves the text alone while someone types in it.
import { useState, type InputHTMLAttributes } from "react";
import { leftNumber, typedNumber, type NumberLimits } from "../lib/typedNumber";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "defaultValue" | "onChange" | "onBlur" | "type" | "min" | "max"> &
  NumberLimits & { value: number | undefined; onChange: (v: number) => void };

/**
 * `onChange` gets each number that is inside the limits as it is typed; when
 * the field is left, a number outside them is held to the nearest limit and
 * an empty field goes back to `value`.
 */
export function NumberInput({ value, onChange, min, max, whole, onKeyDown, ...rest }: Props) {
  // What is being typed; null shows the value.
  const [text, setText] = useState<string | null>(null);
  const take = (v: number | null) => {
    if (v !== null && v !== value) onChange(v);
  };
  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      value={text ?? value ?? ""}
      onChange={(e) => {
        setText(e.target.value);
        take(typedNumber(e.target.value, { min, max, whole }));
      }}
      onBlur={() => {
        if (text !== null) take(leftNumber(text, { min, max, whole }));
        setText(null);
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}
