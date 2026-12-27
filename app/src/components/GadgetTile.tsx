// One picture in the + Gadget menu: the gadget drawn small over its name.
// The whole tile is the button; `actions` sit on top of it.
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";

/** Dotted like graph paper, so a gadget with a see-through background still stands out. */
export const STAGE = "bg-bg/80 bg-[radial-gradient(circle_at_1px_1px,color-mix(in_srgb,var(--fg)_13%,transparent)_1px,transparent_1.5px)] bg-[length:14px_14px]";

export function GadgetTile({
  name,
  hint,
  picture,
  onAdd,
  tag,
  badge = true,
  disabled,
  caption,
  actions,
  ...data
}: {
  name: string;
  /** In the tooltip, under the name. */
  hint?: string;
  picture: ReactNode;
  onAdd: () => void;
  /** Small words under the name. */
  tag?: string;
  /** Shows "+ Add" while pointed at. */
  badge?: boolean;
  disabled?: boolean;
  /** Instead of the name. */
  caption?: ReactNode;
  actions?: ReactNode;
  "data-add-inst"?: string;
  "data-testid"?: string;
  "data-tile"?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className={`group/tile relative flex flex-col rounded-lg border border-line overflow-hidden ${disabled ? "" : "hover:border-primary focus-within:border-primary"}`}>
      <button type="button" className="absolute inset-0 rounded-lg outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:cursor-default" title={hint ? `${name}\n${hint}` : name} aria-label={name} disabled={disabled} onClick={onAdd} {...data} />
      <div className={`h-[104px] shrink-0 p-1.5 pointer-events-none ${STAGE} ${disabled ? "opacity-50" : ""}`}>{picture}</div>
      <div className={`relative grow min-h-9 ps-2 pe-1 py-1 flex items-center gap-1 text-[12px] leading-[14px] bg-raised/60 ${caption ? "" : "pointer-events-none"} ${actions && !caption ? "pointer-coarse:flex-col pointer-coarse:items-stretch" : ""}`}>
        {caption ?? (
          <span className="min-w-0 flex-1">
            <span className="line-clamp-3 wrap-break-word">{name}</span>
            {tag && <span className="block text-[10px] leading-3 text-dim truncate">{tag}</span>}
          </span>
        )}
        {!caption && actions && <span className="hidden shrink-0 pointer-events-auto group-hover/tile:flex group-focus-within/tile:flex pointer-coarse:flex pointer-coarse:justify-end">{actions}</span>}
      </div>
      {badge && !disabled && (
        <span className="absolute top-1.5 end-1.5 h-6 px-2 rounded-md bg-primary text-primary-fg text-[11.5px] font-semibold inline-flex items-center gap-1 pointer-events-none opacity-0 group-hover/tile:opacity-100 group-focus-within/tile:opacity-100">
          <Plus size={12} /> {t("gadgetMenu.add")}
        </span>
      )}
    </div>
  );
}
