// "Reset to defaults" at the end of a settings section: one click puts the
// section's settings back, and the same line then offers Undo. Dimmed while
// everything is at its default. Keys, files, saved items and connections the
// user added are never part of a reset: leave them out of `app` and `keys`.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import { create } from "zustand";
import type { PrefsStore } from "../lib/prefs";
import { diffFrom, pickKeys } from "../lib/sectionReset";
import { DEFAULT_SETTINGS, useApp, type Settings } from "../lib/store";

/** How long the line offers Undo. */
const UNDO_MS = 30_000;

/**
 * The line itself. `onReset` puts the defaults in place and returns what
 * undoes it. Undo goes away once a setting of the section is changed again.
 */
export function ResetLink({ changed, disabled, onReset }: { changed: boolean; disabled?: boolean; onReset: () => () => void }) {
  const { t } = useTranslation();
  const [undo, setUndo] = useState<{ run: () => void } | null>(null);
  useEffect(() => {
    if (changed) setUndo(null);
  }, [changed]);
  useEffect(() => {
    if (!undo) return;
    const id = setTimeout(() => setUndo(null), UNDO_MS);
    return () => clearTimeout(id);
  }, [undo]);
  const offer = !changed && undo;
  const link = "inline-flex items-center gap-1 rounded-sm text-primary enabled:hover:underline disabled:text-dim disabled:cursor-default outline-none focus-visible:ring-1 focus-visible:ring-primary";
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-1.5 px-3 py-1.5 text-[11px]" data-testid="reset-section" data-changed={changed}>
      <span role="status" className="text-muted">
        {offer ? t("common.resetDone") : ""}
      </span>
      {/* One button for both, so keyboard focus stays on it. */}
      <button
        type="button"
        className={link}
        disabled={disabled || (!changed && !offer)}
        title={!changed && !offer ? t("common.atDefaults") : undefined}
        onClick={() => {
          if (offer) {
            offer.run();
            setUndo(null);
          } else setUndo({ run: onReset() });
        }}
      >
        {!offer && <RotateCcw size={11} aria-hidden />}
        {t(offer ? "common.undo" : "common.resetDefaults")}
      </button>
    </div>
  );
}

const useNothing = create(() => ({}));

/** Resets app settings, the settings of one prefs store, or both. */
export function ResetSection<T extends object = object>({
  app = [],
  also,
  extra,
  prefs,
  keys,
  disabled,
  after,
}: {
  /** App settings of this section. */
  app?: readonly (keyof Settings)[];
  /** App settings whose value after a reset isn't the one in DEFAULT_SETTINGS. */
  also?: Partial<Settings>;
  /** One more setting that isn't a whole field, such as one stream's entry in a map: `reset` returns its undo. */
  extra?: { changed: boolean; reset: () => () => void };
  prefs?: PrefsStore<T>;
  /** The settings of `prefs` in this section (default: all of them). */
  keys?: readonly (keyof T)[];
  disabled?: boolean;
  /** Runs after the reset and after its undo, to apply the values. */
  after?: () => void;
}) {
  const settings = useApp((s) => s.settings);
  const saved = (prefs ?? useNothing)() as T;
  const appTo: Partial<Settings> = { ...pickKeys(DEFAULT_SETTINGS, app), ...also };
  const prefsTo: Partial<T> = prefs ? pickKeys(prefs.defaults, keys ?? (Object.keys(prefs.defaults) as (keyof T)[])) : {};
  const appOld = diffFrom(settings, appTo);
  const prefsOld = diffFrom(saved, prefsTo);
  const nApp = Object.keys(appOld).length;
  const nPrefs = Object.keys(prefsOld).length;
  const write = (a: Partial<Settings>, p: Partial<T>) => {
    if (nApp) useApp.getState().setSettings(a);
    if (nPrefs) prefs?.getState().set(p);
    after?.();
  };
  return (
    <ResetLink
      changed={nApp + nPrefs > 0 || !!extra?.changed}
      disabled={disabled}
      onReset={() => {
        const undoExtra = extra?.changed ? extra.reset() : null;
        write(appTo, prefsTo);
        return () => {
          undoExtra?.();
          write(appOld, prefsOld);
        };
      }}
    />
  );
}
