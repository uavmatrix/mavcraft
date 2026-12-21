// One package delivery in the Plan table: its rows shown as a single line
// (method, what it does, the drop point, the height it flies at), which is
// picked, dragged and deleted as one. The chevron shows the rows the vehicle
// gets, read-only; the pencil (or a double-click) opens the delivery card to
// change them.
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import { ChevronDown, ChevronRight, GripVertical, Package, Pencil, Plus, X } from "lucide-react";
import type { MissionItem } from "../lib/core";
import type { FoundDelivery } from "../lib/delivery";
import { editDeliveryAt } from "../lib/deliveryState";
import { fmtDistance } from "../lib/geo";
import { fmtDuration, type legs } from "../lib/mission";
import { FRAMES } from "../lib/missionCommands";
import { fmtNum, unitOf } from "../lib/units";
import { isolate } from "../lib/bidi";

interface Props {
  found: FoundDelivery;
  /** Its place among the plan's deliveries (0-based). */
  index: number;
  legs: ReturnType<typeof legs>;
  items: MissionItem[];
  cols: string;
  selected: boolean;
  expanded: boolean;
  onToggle: () => void;
  onSelect: (e: React.MouseEvent) => void;
  onInsert: () => void;
  onDelete: () => void;
  dragging: boolean;
  onGripDown: (e: React.PointerEvent) => void;
}

/** What the delivery does, in a few words, for the table and the map tooltips. */
export function deliverySummary(f: FoundDelivery): string {
  const t = i18n.t.bind(i18n);
  const d = f.delivery;
  const alt = (m: number) => `${fmtNum("alt", m, 0)} ${unitOf("alt")}`;
  const parts: string[] = [];
  switch (d.method) {
    case "place":
      parts.push(d.maxDescent > 0 ? t("delivery.table.place", { max: alt(d.maxDescent) }) : t("delivery.table.placeNoMax"));
      break;
    case "gripper":
      parts.push(t("delivery.table.hover", { alt: alt(d.dropAlt), settle: d.settle, wait: d.wait }));
      break;
    case "servo":
      parts.push(t("delivery.table.servo", { n: d.servo.channel, pwm: d.servo.pwm }), t("delivery.table.hover", { alt: alt(d.dropAlt), settle: d.settle, wait: d.wait }));
      break;
    case "winch":
      parts.push(t("delivery.table.winch", { alt: alt(d.dropAlt), line: alt(d.winch.length) }));
      if (d.winch.gripper) parts.push(t("delivery.table.hook"));
      break;
  }
  parts.push(d.after === "rtl" ? t("delivery.afterRtl") : t("delivery.afterContinue"));
  return parts.join(" · ");
}

export function DeliveryRow({ found, index, legs, items, cols, selected, expanded, onToggle, onSelect, onInsert, onDelete, dragging, onGripDown }: Props) {
  const { t } = useTranslation();
  const { start, count, delivery: d } = found;
  const end = start + count - 1;
  const leg = legs[start];
  // When the delivery is done: the last of its rows with a time.
  let eta: number | null = null;
  for (let k = end; k >= start && eta === null; k--) eta = legs[k]?.eta ?? null;
  const frame = FRAMES.find((f) => f.id === found.frame);
  const head = items[start];
  const edit = () => editDeliveryAt(start);
  return (
    <div
      data-row={start}
      data-delivery-row={index}
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest("button")) onSelect(e);
      }}
      onDoubleClick={edit}
      className={`grid gap-1 px-2 py-[3px] items-center border-b border-line/50 text-xs ${selected ? "bg-raised shadow-[inset_3px_0_var(--route)]" : "hover:bg-raised/50"} ${dragging ? "opacity-40" : ""}`}
      style={{ gridTemplateColumns: cols }}
      title={t("delivery.table.hint")}
    >
      <span onPointerDown={onGripDown} className="text-dim hover:text-fg cursor-grab touch-none self-stretch flex items-center justify-center" title={t("plan.dragRow")}>
        <GripVertical size={12} />
      </span>
      <span className="num text-muted whitespace-nowrap" title={t("delivery.table.rows", { from: start, to: end })}>
        {start}
        <span className="text-dim">–{end}</span>
      </span>
      <div className="flex items-center gap-1 min-w-0 h-6">
        <button className="text-dim hover:text-fg shrink-0" onClick={onToggle} title={t(expanded ? "delivery.table.hideRows" : "delivery.table.showRows", { count })} data-testid="delivery-row-toggle">
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        <span className="shrink-0 w-5 h-5 rounded grid place-items-center border border-primary text-primary bg-primary/10">
          <Package size={12} />
        </span>
        <b className="font-semibold truncate">
          {t("delivery.table.name", { method: t(`delivery.method.${d.method}`) })}
        </b>
        <span className="text-dim shrink-0">{t("delivery.table.count", { count })}</span>
        <span className="truncate text-muted ms-1.5" title={deliverySummary(found)}>
          {deliverySummary(found)}
        </span>
      </div>
      <span className="col-span-4" />
      <span className="num text-end text-muted">{d.at.lat.toFixed(7)}</span>
      <span className="num text-end text-muted">{d.at.lon.toFixed(7)}</span>
      <span className="num text-end text-muted">{fmtNum("alt", head?.z ?? d.cruiseAlt, 1)}</span>
      <span className="text-muted truncate">{frame ? t(frame.key) : found.frame}</span>
      <span className="num text-end text-muted">{leg?.dist != null ? fmtDistance(leg.dist) : ""}</span>
      <span className="num text-end text-muted">{leg?.grad != null ? isolate(`${leg.grad.toFixed(0)}%`) : ""}</span>
      <span className="num text-end text-muted">{leg?.az != null ? isolate(`${leg.az.toFixed(0)}°`) : ""}</span>
      <span className="num text-end text-muted">{fmtDuration(eta)}</span>
      <span className="flex justify-end gap-0.5">
        <button className="text-dim hover:text-primary" onClick={edit} title={t("delivery.table.edit")} data-testid="delivery-row-edit">
          <Pencil size={12} />
        </button>
        <button className="text-dim hover:text-fg" onClick={onInsert} title={t("plan.insertAfter")}>
          <Plus size={13} />
        </button>
        <button className="text-dim hover:text-bad" onClick={onDelete} title={t("delivery.table.delete")} data-testid="delivery-row-delete">
          <X size={13} />
        </button>
      </span>
    </div>
  );
}
