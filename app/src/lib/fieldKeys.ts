// Keys of a one-value field: Enter or leaving it commits, Escape puts the old value back.
import { useRef, type FocusEvent, type KeyboardEvent, type RefObject } from "react";

/**
 * The handlers behind `useFieldKeys`. Escape leaves the field, and leaving
 * commits: that blur comes before React has drawn the old text again, so
 * without `undo` it would commit the text Escape was meant to drop.
 */
export function fieldKeys(undo: RefObject<boolean>, commit: () => void, reset: () => void) {
  return {
    onBlur: (_e?: FocusEvent<HTMLInputElement>) => {
      const drop = undo.current;
      undo.current = false;
      if (!drop) commit();
    },
    onKeyDown: (e: Pick<KeyboardEvent<HTMLInputElement>, "key" | "currentTarget">) => {
      if (e.key === "Escape") {
        undo.current = true;
        reset();
      }
      if (e.key === "Escape" || e.key === "Enter") e.currentTarget.blur();
    },
  };
}

/** onBlur and onKeyDown for a text field that holds one value. */
export function useFieldKeys(commit: () => void, reset: () => void) {
  return fieldKeys(useRef(false), commit, reset);
}
