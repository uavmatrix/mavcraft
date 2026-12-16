// MAVLink inspector: every message heard on every link, grouped by sender
// (system id, component id, what it is and the link), with rates and the
// latest fields. "Show GCS" adds the messages this app sends itself. Click a
// message to see its fields and, for the active autopilot, ask for a rate.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, ChevronDown, ChevronRight, Search } from "lucide-react";
import branding from "../../branding.json";
import { run } from "../../lib/actions";
import { core } from "../../lib/core";
import { definePrefs } from "../../lib/prefs";
import { filterGroups, groupHz, prettyAutopilot, prettyType } from "../../lib/inspector";
import { tools, type InspectorSnapshot, type MsgGroup, type MsgStat } from "../../lib/tools";
import { useApp } from "../../lib/store";
import { Header, NeedVehicle } from "./common";
import { linkLabel } from "../../lib/linkLabel";

const RATES = [0, 1, 2, 5, 10, 25, 50];

export const useInspectorPrefs = definePrefs("inspector", { showGcs: false });

const KINDS = ["autopilot", "gcs", "camera", "gimbal", "companion", "adsb", "remoteId", "radio", "peripheral", "gps", "servo", "battery", "logger", "imu", "osd", "tracker", "bridge", "other"];

export function InspectorPage() {
  const { t } = useTranslation();
  // Shows what is on the links, vehicle or not: it is most needed when the
  // vehicle has gone quiet, and for links with only a radio, gimbal or ADS-B.
  const has = useApp((s) => s.connected);
  const prefs = useInspectorPrefs();
  const [snap, setSnap] = useState<InspectorSnapshot | null>(null);
  const [open, setOpen] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [paused, setPaused] = useState(false);
  const [collapsed, setCollapsed] = useState<string[]>([]);

  useEffect(() => {
    if (!has) return;
    void tools.inspectorStart();
    return () => void tools.inspectorStop();
  }, [has]);

  useEffect(() => {
    if (!has || paused) return;
    let alive = true;
    const tick = async () => {
      const s = await tools.inspectorSnapshot(open).catch(() => null);
      if (alive && s) setSnap(s);
    };
    void tick();
    const id = setInterval(tick, 500);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [has, paused, open]);

  const kindLabel = (k: string) => t(`tools.inspector.kinds.${KINDS.includes(k) ? k : "other"}`);
  const groups = useMemo(
    () => filterGroups(snap?.groups ?? [], q, prefs.showGcs, (k) => t(`tools.inspector.kinds.${KINDS.includes(k) ? k : "other"}`)),
    [snap, q, prefs.showGcs, t],
  );

  if (!has) return <NeedVehicle />;
  const count = groups.reduce((a, g) => a + g.messages.length, 0);
  const total = groups.reduce((a, g) => a + groupHz(g), 0);
  const toggleGroup = (key: string) => setCollapsed(collapsed.includes(key) ? collapsed.filter((k) => k !== key) : [...collapsed, key]);

  return (
    <div>
      <Header title={t("tools.pages.inspector")}>
        <span className="text-[11px] text-dim num">{t("tools.inspector.total", { count, hz: total.toFixed(0) })}</span>
        <div className="relative">
          <Search size={12} className="absolute start-2 top-2 text-dim" />
          <input className="input ps-6 w-52" placeholder={t("tools.inspector.filter")} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted" title={t("tools.inspector.showGcsHelp", { app: branding.shortName })}>
          <input type="checkbox" className="accent-(--primary)" checked={prefs.showGcs} onChange={(e) => prefs.set({ showGcs: e.target.checked })} />
          {t("tools.inspector.showGcs")}
        </label>
        <button className="btn" onClick={() => setPaused(!paused)}>
          {paused ? t("tools.inspector.resume") : t("tools.inspector.pause")}
        </button>
      </Header>
      <table className="w-full text-[12px]">
        <thead>
          <tr className="text-[10.5px] text-dim text-start border-b border-line">
            <th className="font-normal px-3 py-1">{t("tools.inspector.message")}</th>
            <th className="font-normal py-1 w-14 text-end">{t("tools.inspector.id")}</th>
            <th className="font-normal py-1 w-20 text-end">{t("tools.inspector.rate")}</th>
            <th className="font-normal py-1 w-24 text-end pe-3">{t("tools.inspector.count")}</th>
          </tr>
        </thead>
        {groups.map((g) => {
          const shut = collapsed.includes(g.key) && !q.trim();
          const canAsk = !g.out && !!snap && g.sysid === snap.active_sysid && g.compid === snap.active_compid;
          return (
            <tbody key={g.key}>
              <GroupRow g={g} collapsed={shut} kind={kindLabel(g.kind)} toggle={() => toggleGroup(g.key)} />
              {!shut &&
                g.messages.map((s) => {
                  const isOpen = open.includes(s.key);
                  return (
                    <Row
                      key={s.key}
                      s={s}
                      out={g.out}
                      canAsk={canAsk}
                      isOpen={isOpen}
                      stale={s.age_ms > 3000}
                      toggle={() => setOpen(isOpen ? open.filter((x) => x !== s.key) : [...open, s.key])}
                    />
                  );
                })}
            </tbody>
          );
        })}
      </table>
      {snap && groups.length === 0 && <p className="p-4 text-[12px] text-dim">{t("tools.inspector.none")}</p>}
    </div>
  );
}

function GroupRow({ g, collapsed, kind, toggle }: { g: MsgGroup; collapsed: boolean; kind: string; toggle: () => void }) {
  const { t } = useTranslation();
  // The type only when it says more than the kind ("Camera Camera").
  const type = prettyType(g.mav_type);
  const detail = g.out
    ? t("tools.inspector.thisApp", { app: branding.shortName })
    : [prettyAutopilot(g.autopilot), type.toLowerCase() === kind.toLowerCase() ? "" : type].filter(Boolean).join(" · ");
  const hz = groupHz(g);
  return (
    <tr className="border-b border-line bg-raised/40 hover:bg-raised/70 cursor-default" onClick={toggle}>
      <td colSpan={2} className="px-3 py-1">
        <span className="flex items-center gap-1.5 min-w-0">
          {collapsed ? <ChevronRight size={12} className="text-dim shrink-0" /> : <ChevronDown size={12} className="shrink-0" />}
          <span className="num font-semibold shrink-0">{t("tools.inspector.ids", { sys: g.sysid, comp: g.compid })}</span>
          {g.out ? (
            <span className="flex items-center gap-0.5 rounded px-1 text-[10.5px] font-medium bg-primary/15 text-primary shrink-0" title={t("tools.inspector.sentHelp")}>
              <ArrowUpRight size={11} />
              {t("tools.inspector.sent")}
            </span>
          ) : (
            <span className="rounded px-1 text-[10.5px] bg-line/60 text-muted shrink-0">{kind}</span>
          )}
          {detail && <span className="text-muted truncate">{detail}</span>}
          {g.link && (
            <span className="text-dim truncate num text-[11px]" title={g.link}>
              {g.out ? t("tools.inspector.on", { link: linkLabel(g.link) }) : t("tools.inspector.via", { link: linkLabel(g.link) })}
            </span>
          )}
        </span>
      </td>
      <td className="py-1 text-end num text-muted">{hz >= 10 ? hz.toFixed(0) : hz.toFixed(1)} Hz</td>
      <td className="py-1 text-end num pe-3 text-dim">{t("tools.inspector.types", { count: g.messages.length })}</td>
    </tr>
  );
}

function Row({ s, out, canAsk, isOpen, stale, toggle }: { s: MsgStat; out: boolean; canAsk: boolean; isOpen: boolean; stale: boolean; toggle: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      <tr className={`border-b border-line/50 hover:bg-raised/50 cursor-default ${stale ? "text-dim" : ""}`} onClick={toggle}>
        <td className="ps-7 pe-3 py-0.5">
          <span className="flex items-center gap-1 num">
            {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} className="text-dim" />}
            {s.name}
            {out && <ArrowUpRight size={11} className="text-primary" aria-label={t("tools.inspector.sent")} />}
          </span>
        </td>
        <td className="py-0.5 text-end num text-dim">{s.id}</td>
        <td className="py-0.5 text-end num">{s.hz >= 10 ? s.hz.toFixed(0) : s.hz.toFixed(1)} Hz</td>
        <td className="py-0.5 text-end num pe-3 text-muted">{s.count}</td>
      </tr>
      {isOpen && (
        <tr className="border-b border-line/50 bg-raised/30">
          <td colSpan={4} className="ps-7 pe-3 py-1.5">
            <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-x-4 gap-y-0.5 text-[11.5px]">
              {s.fields &&
                Object.entries(flatten(s.fields)).map(([k, v]) => (
                  <div key={k} className="flex gap-2 min-w-0">
                    <span className="text-dim shrink-0">{k}</span>
                    <span className="num truncate" title={v}>
                      {v}
                    </span>
                  </div>
                ))}
            </div>
            {canAsk && (
              <div className="flex items-center gap-2 pt-1.5 text-[11px]">
                <span className="text-dim">{t("tools.inspector.askRate")}</span>
                <div className="seg">
                  {RATES.map((r) => (
                    <button key={r} onClick={() => run(core.setMessageRate(s.id, r), "tools.inspector.rateSet", { name: s.name })}>
                      {r === 0 ? t("tools.inspector.default") : `${r}`}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

/** Message fields as display strings; nested enums/arrays shortened. */
export function flatten(fields: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === "type") continue;
    if (Array.isArray(v)) {
      const isText = v.length > 0 && v.every((x) => typeof x === "number" && x >= 0 && x < 256) && v.some((x) => x >= 32 && x < 127);
      const text = isText ? String.fromCharCode(...(v as number[]).filter((x) => x !== 0)) : "";
      out[k] = isText && /^[\x20-\x7e]+$/.test(text) ? text : `[${v.slice(0, 16).join(", ")}${v.length > 16 ? ", …" : ""}]`;
    } else if (v && typeof v === "object") {
      out[k] = "type" in (v as object) ? String((v as { type: unknown }).type) : JSON.stringify(v);
    } else if (typeof v === "number" && !Number.isInteger(v)) {
      out[k] = String(+v.toPrecision(6));
    } else {
      out[k] = String(v);
    }
  }
  return out;
}
