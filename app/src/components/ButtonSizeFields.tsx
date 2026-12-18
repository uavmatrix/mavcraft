// One button's own size, over the gadget's (Appearance › Buttons): what its
// face shows, its cells in a control panel or its width and height in a
// Flight controls row, its icon and text size. 0 / "Gadget" follows the gadget.
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import { BTN_FACES, BTN_SIZE_RANGES, cleanBtnSize, type BtnFace, type BtnSize } from "../lib/gadgetLook";

type NumKey = keyof typeof BTN_SIZE_RANGES;

export function ButtonSizeFields({ size, onChange, where }: { size: BtnSize | undefined; onChange: (s: BtnSize | undefined) => void; where: "buttons" | "flight" }) {
  const { t } = useTranslation();
  const s = size ?? {};
  const set = (p: Partial<BtnSize>) => onChange(cleanBtnSize({ ...s, ...p }));
  const face = s.face ?? "auto";
  const row = (k: NumKey, label: string, unit: string) => {
    const [, max, step] = BTN_SIZE_RANGES[k];
    const span = k === "cols" || k === "rows";
    // Spans start at one cell; the rest at 0, which follows the gadget.
    const min = span ? 1 : 0;
    const v = s[k] ?? (span ? 1 : 0);
    const text = !span && v === 0 ? t("gadgetLook.own.gadget") : t("gadgetLook.unit", { v, unit });
    return (
      <label key={k} className="grid grid-cols-[78px_1fr_44px] items-center gap-2 h-6">
        <span className="text-dim truncate" title={label}>
          {label}
        </span>
        <input type="range" className="w-full accent-(--primary)" min={min} max={max} step={step} value={v} aria-label={label} onChange={(e) => set({ [k]: Number(e.target.value) })} />
        <span className="num text-end text-dim truncate" aria-hidden title={text}>
          {text}
        </span>
      </label>
    );
  };
  return (
    <div className="grid gap-1" data-btn-size>
      <div className="flex items-center">
        <span className="text-dim">{t("gadgetLook.own.title")}</span>
        {size && (
          <button className="ms-auto text-[10.5px] text-dim hover:text-fg flex items-center gap-1" onClick={() => onChange(undefined)}>
            <RotateCcw size={10} />
            {t("gadgetLook.own.reset")}
          </button>
        )}
      </div>
      <p className="text-[10.5px] text-dim leading-snug -mt-0.5">{t("gadgetLook.own.hint")}</p>
      <div className="seg w-full" role="radiogroup" aria-label={t("gadgetLook.btn.face")}>
        {BTN_FACES.map((f: BtnFace) => (
          <button key={f} role="radio" aria-checked={face === f} data-on={face === f} className="flex-1 min-w-0 px-1! h-6! text-[10.5px]! truncate" title={f === "auto" ? t("gadgetLook.own.gadgetHint") : t(`gadgetLook.btn.facesHint.${f}`)} onClick={() => set({ face: f })}>
            {f === "auto" ? t("gadgetLook.own.gadget") : t(`gadgetLook.btn.faces.${f}`)}
          </button>
        ))}
      </div>
      {where === "buttons" ? (
        <>
          {row("cols", t("gadgetLook.own.cols"), "")}
          {row("rows", t("gadgetLook.own.rows"), "")}
        </>
      ) : (
        <>
          {row("w", t("gadgetLook.btn.width"), "px")}
          {row("h", t("gadgetLook.btn.height"), "px")}
        </>
      )}
      {row("icon", t("gadgetLook.btn.icon"), "px")}
      {row("text", t("gadgetLook.own.text"), "%")}
    </div>
  );
}
