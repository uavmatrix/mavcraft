// DroneCAN setup: each CAN bus drawn as a line with its nodes hanging off it,
// live traffic below, and the picked node (parameters, firmware, info) or the
// port settings in a panel on the right. The autopilot forwards one bus at a
// time; the core takes turns between buses and stays on a selected node's bus.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { X, Settings2, Pause, Play, Upload, RotateCw, Save } from "lucide-react";
import { core, inTauri, type CanNode, type CanParam } from "../../../lib/core";
import { errorText, run } from "../../../lib/actions";
import { useApp, useVehicle } from "../../../lib/store";
import { ask, guard } from "../../../lib/safety";
import { shownSysid } from "../../../lib/fleet";
import {
  CAN_BITRATES,
  CAN_PROTOCOLS,
  canPorts,
  dronecanBuses,
  filterTraffic,
  fmtUptime,
  forgetUnwritten,
  fwProgress,
  healthTone,
  keepUnwritten,
  modeKey,
  parseValue,
  sameValue,
  selectNode,
  setTraffic,
  shortName,
  showValue,
  swVersion,
  typeLabel,
  unwrittenEdits,
  useCan,
  useCanPrefs,
  vcsHex,
  watchCan,
  writeCanParams,
} from "../../../lib/dronecan";
import { ParamNumber, ParamSelect, Row, SectionTitle, useParam } from "../../../components/ParamControls";
import { Notice } from "./common";
import { arrow, isolate } from "../../../lib/bidi";

const TONE_BG = {
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  off: "bg-dim",
} as const;
const TONE_TEXT = {
  ok: "text-ok",
  warn: "text-warn",
  bad: "text-bad",
  off: "text-dim",
} as const;

function dot(n: CanNode) {
  return <i className={`inline-block w-2 h-2 rounded-full shrink-0 ${TONE_BG[healthTone(n)]}`} />;
}

function spark(values: number[], w: number, h: number) {
  if (values.length < 2) return <svg width={w} height={h} />;
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * w).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`).join(" ");
  return (
    <svg width={w} height={h} aria-hidden>
      <polyline points={pts} fill="none" stroke="var(--primary)" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  );
}

/** What a node is, in a word or two: its role from what it broadcasts, else its short name. */
function useNodeTitle() {
  const { t } = useTranslation();
  return (n: CanNode) => {
    if (n.roles.length)
      return n.roles
        .slice(0, 3)
        .map((r) => t(`dronecan.role.${r}`))
        .join(" · ");
    return n.info ? shortName(n.info.name) : t("dronecan.node", { id: n.id });
  };
}

export function CanPage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const ports = useMemo(() => canPorts(params), [params]);
  const buses = useMemo(() => dronecanBuses(params), [params]);
  const busKey = buses.join(",");
  const state = useCan((s) => s.state);
  const err = useCan((s) => s.error);
  const selected = useCan((s) => s.selected);
  const showPorts = useCan((s) => s.ports);
  const set = useCan((s) => s.set);
  const armed = useVehicle((v) => v.armed, false);

  useEffect(() => {
    if (!busKey) return;
    return watchCan(busKey.split(",").map(Number));
  }, [busKey]);

  const nodes = state?.nodes ?? [];
  const node = selected ? nodes.find((n) => n.bus === selected.bus && n.id === selected.id) : undefined;
  const panel = showPorts || buses.length === 0 ? "ports" : node ? "node" : null;
  const forwardErr = err ?? state?.error ?? null;

  return (
    <div className="absolute inset-0 flex">
      <div className={`flex-1 min-w-0 overflow-y-auto px-4 py-3 ${panel ? "" : "rail-pad-4"}`}>
        <div className="flex items-baseline gap-3 pb-2">
          <h2 className="text-[15px] font-semibold">{t("dronecan.title")}</h2>
          <span className="text-[11.5px] text-dim">
            {buses.length
              ? t("dronecan.subtitle", {
                  count: nodes.filter((n) => n.online).length,
                })
              : t("dronecan.noBusShort")}
          </span>
          <span className="flex-1" />
          <button
            className={`btn h-6 ${panel === "ports" ? "ring-1 ring-primary/60" : ""}`}
            onClick={() => set({ ports: !showPorts, selected: showPorts ? selected : null })}
          >
            <Settings2 size={12} className="inline -mt-px me-1" />
            {t("dronecan.portSettings")}
          </button>
        </div>
        {armed && <Notice tone="warn">{t("dronecan.armed")}</Notice>}
        {forwardErr && buses.length > 0 && (
          <Notice tone="warn">
            {t(`dronecan.forwardError.${forwardErr}`, {
              defaultValue: errorText({ code: forwardErr }),
            })}
          </Notice>
        )}
        {buses.length === 0 ? (
          <div className="mt-6 max-w-[520px] text-[12px] text-muted leading-relaxed">
            <p className="mb-2">{t("dronecan.noBus")}</p>
            <p className="text-dim">{t("dronecan.noBusHelp")}</p>
          </div>
        ) : (
          buses.map((b) => <BusLane key={b} bus={b} port={ports.find((p) => p.bus === b)?.bitrate} nodes={nodes.filter((n) => n.bus === b)} />)
        )}
        {buses.length > 0 && <TrafficView />}
      </div>
      {panel && (
        <aside className="rail-w-400 rail-pad shrink-0 border-s border-line bg-panel overflow-y-auto">
          {panel === "ports" ? <PortsPanel /> : node && <NodePanel key={`${node.bus}:${node.id}`} node={node} />}
        </aside>
      )}
    </div>
  );
}

function BusLane({ bus, port, nodes }: { bus: number; port: number | undefined; nodes: CanNode[] }) {
  const { t } = useTranslation();
  const title = useNodeTitle();
  const watching = useCan((s) => s.state?.watching);
  const rate = useCan((s) => s.state?.buses.find((b) => b.bus === bus)?.rate ?? 0);
  const history = useCan((s) => s.rates[bus]);
  const selected = useCan((s) => s.selected);
  const live = watching === bus;
  return (
    <section className="mb-5">
      <div className="flex items-center gap-2 mb-1 text-[11.5px]">
        <b className="text-[12px]">{t("dronecan.bus", { n: bus + 1 })}</b>
        <span className="text-dim">
          {t("dronecan.protocolDroneCan")}
          {port ? ` · ${port >= 1e6 ? isolate(`${port / 1e6} Mbit/s`) : isolate(`${port / 1e3} kbit/s`)}` : ""}
        </span>
        {live ? (
          <>
            <span className="num text-dim">{t("dronecan.frames", { n: Math.round(rate) })}</span>
            {spark(history ?? [], 80, 14)}
          </>
        ) : (
          <button className="text-dim hover:text-fg underline-offset-2 hover:underline" onClick={() => void core.canFocus(bus).catch(() => {})}>
            {t("dronecan.notWatched")}
          </button>
        )}
      </div>
      <div className="relative">
        {/* The bus line, with a drop to each node card. */}
        <div
          className={`absolute start-0 end-0 top-[10px] h-[3px] rounded ${live ? "bg-gradient-to-r from-primary/70 via-primary/40 to-primary/10" : "bg-line"}`}
        />
        {nodes.length === 0 ? (
          <p className="pt-7 text-[11.5px] text-dim">{live ? t("dronecan.listening") : t("dronecan.notSeen")}</p>
        ) : (
          <div className="flex gap-2.5 flex-wrap ps-4 relative">
            {nodes.map((n) => {
              const on = selected?.bus === n.bus && selected.id === n.id;
              return (
                <button
                  key={n.id}
                  onClick={() => selectNode(on ? null : { bus: n.bus, id: n.id })}
                  className={`relative mt-[24px] w-[156px] text-start rounded-lg border bg-panel px-2.5 py-2 transition-colors ${
                    on ? "border-primary ring-2 ring-primary/25" : "border-line hover:border-muted"
                  } ${n.online ? "" : "opacity-55 border-dashed"}`}
                >
                  <span className={`absolute start-1/2 -top-[12px] w-px h-[11px] ${live ? "bg-primary/50" : "bg-line"}`} />
                  <span className="flex items-center gap-1.5">
                    {dot(n)}
                    <span className="num text-[11px] text-dim">#{n.id}</span>
                    <span className="flex-1" />
                    <span className="num text-[10px] text-dim">{n.online && live ? t("dronecan.perSecond", { n: Math.round(n.rate) }) : "–"}</span>
                  </span>
                  <span className="block text-[12px] font-medium mt-1 truncate">{title(n)}</span>
                  <span className="block text-[10.5px] text-dim truncate">{n.info?.name ?? "…"}</span>
                  <span className="block text-[10.5px] text-muted num mt-0.5 truncate">
                    {n.online ? `${swVersion(n) ?? "–"} · ${t("dronecan.up", { time: fmtUptime(n.status.uptime_sec) })}` : t("dronecan.offline")}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

function TrafficView() {
  const { t } = useTranslation();
  const on = useCanPrefs((s) => s.traffic);
  const rows = useCan((s) => s.traffic);
  const paused = useCan((s) => s.paused);
  const set = useCan((s) => s.set);
  const [filter, setFilter] = useState("");
  const shown = useMemo(() => filterTraffic(rows, filter).slice(-200).reverse(), [rows, filter]);
  return (
    <div className="rounded-lg border border-line bg-panel overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-line text-[11.5px]">
        <b>{t("dronecan.traffic")}</b>
        <span className="text-dim">{on ? t("dronecan.trafficOn") : t("dronecan.trafficOff")}</span>
        <span className="flex-1" />
        {on && (
          <>
            <input className="input h-6 w-[170px]" placeholder={t("dronecan.trafficFilter")} value={filter} onChange={(e) => setFilter(e.target.value)} />
            <button className="btn h-6" onClick={() => set({ paused: !paused })} title={paused ? t("dronecan.resume") : t("dronecan.pause")}>
              {paused ? <Play size={12} /> : <Pause size={12} />}
            </button>
            <button className="btn h-6" onClick={() => set({ traffic: [] })}>
              {t("dronecan.clear")}
            </button>
          </>
        )}
        <button className={`btn h-6 ${on ? "" : "btn-primary"}`} onClick={() => setTraffic(!on)}>
          {on ? t("dronecan.trafficStop") : t("dronecan.trafficStart")}
        </button>
      </div>
      {on &&
        (shown.length === 0 ? (
          <p className="px-3 py-3 text-[11.5px] text-dim">{t("dronecan.trafficEmpty")}</p>
        ) : (
          <div className="max-h-[320px] overflow-y-auto">
            <table className="w-full text-[11.5px] font-mono">
              <tbody>
                {shown.map((r) => (
                  <tr key={r.seq} className="border-b border-line/50">
                    <td className="px-3 py-0.5 text-dim w-[76px] text-end">{(r.t_ms / 1000).toFixed(3)}</td>
                    <td className="px-2 w-[70px] text-end whitespace-nowrap">
                      {r.source || "–"}
                      {r.dest !== null && <span className="text-dim"> {arrow()} {r.dest}</span>}
                    </td>
                    <td className="px-2 w-[44px] text-dim text-end">{r.type_id}</td>
                    <td className="px-2 w-[230px] truncate max-w-[230px]" title={r.name ?? undefined}>
                      {typeLabel(r.name, r.type_id)}
                      {r.kind !== "msg" && <span className="text-dim"> {t(`dronecan.kind.${r.kind}`)}</span>}
                    </td>
                    <td className="px-2 text-muted truncate max-w-0 w-full" title={r.data}>
                      {r.data}
                      {r.frames > 1 && <span className="text-dim"> ({t("dronecan.framesN", { n: r.frames })})</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </div>
  );
}

function NodePanel({ node }: { node: CanNode }) {
  const { t } = useTranslation();
  const title = useNodeTitle();
  const [tab, setTab] = useState<"params" | "firmware" | "info">("params");
  const tone = healthTone(node);
  return (
    <div>
      <div className="px-3 pt-3 pb-2 flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            {dot(node)}
            <span className="text-[14px] font-semibold truncate">{title(node)}</span>
            <span className="num text-dim text-[11.5px]">#{node.id}</span>
          </div>
          <div className="text-[11px] text-dim font-mono mt-0.5 truncate">{node.info?.name ?? "…"}</div>
        </div>
        <button className="btn btn-ghost h-6 w-6 px-0" onClick={() => selectNode(null)} title={t("dronecan.close")}>
          <X size={13} className="mx-auto" />
        </button>
      </div>
      <div className="mx-3 mb-2 rounded-md border border-line px-2.5 py-1.5 grid grid-cols-3 gap-2 text-[11px]">
        <div>
          <div className="text-dim text-[9.5px] uppercase tracking-wider">{t("dronecan.health")}</div>
          <div className={TONE_TEXT[tone]}>{node.online ? t(`dronecan.healthN.${node.status.health}`) : t("dronecan.offline")}</div>
        </div>
        <div>
          <div className="text-dim text-[9.5px] uppercase tracking-wider">{t("dronecan.uptime")}</div>
          <div className="num">{fmtUptime(node.status.uptime_sec)}</div>
        </div>
        <div>
          <div className="text-dim text-[9.5px] uppercase tracking-wider">{t("dronecan.software")}</div>
          <div className="num">{swVersion(node) ?? "–"}</div>
        </div>
      </div>
      <div className="flex gap-3 border-b border-line px-3 text-[12px]">
        {(["params", "firmware", "info"] as const).map((k) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={`py-1.5 -mb-px border-b-2 ${tab === k ? "border-primary text-fg font-semibold" : "border-transparent text-muted hover:text-fg"}`}
          >
            {t(`dronecan.tab.${k}`)}
          </button>
        ))}
      </div>
      {tab === "params" ? <NodeParams node={node} /> : tab === "firmware" ? <NodeFirmware node={node} /> : <NodeInfoGrid node={node} />}
    </div>
  );
}

function NodeParams({ node }: { node: CanNode }) {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const [list, setList] = useState<CanParam[] | null>(null);
  const [loading, setLoading] = useState(false);
  // What an interrupted write to this node left over is typed in again.
  const [edits, setEdits] = useState<Record<string, string>>(() => unwrittenEdits(shownSysid(), node));
  const alive = useRef(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useApp((s) => s.toast);

  const load = async () => {
    if (!inTauri) return false;
    setLoading(true);
    const r = await run(core.canParams(node.bus, node.id));
    setLoading(false);
    if (r) setList(r);
    return !!r;
  };
  const reload = async () => {
    if (await load()) setEdits({});
  };
  useEffect(() => {
    alive.current = true;
    forgetUnwritten(shownSysid(), node);
    void load();
    return () => void (alive.current = false);
    // A new node (key on the panel) loads its own list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dirty = list
    ? list.flatMap((p) => {
        const text = edits[p.name];
        if (text === undefined) return [];
        const v = parseValue(p, text);
        return v.ok && !sameValue(v.value, p.value) ? [{ p, value: v.value }] : [];
      })
    : [];
  const bad = list ? list.filter((p) => edits[p.name] !== undefined && !parseValue(p, edits[p.name]).ok) : [];

  const write = async () => {
    if (!dirty.length) return;
    // The drone this node is on: the writes stay with it when another one is picked meanwhile.
    const own = shownSysid();
    await guard({ kind: "params", count: dirty.length }, async () => {
      setBusy(true);
      const edited = dirty.map((d) => ({ name: d.p.name, value: d.value }));
      const r = await writeCanParams(list ?? [], edited, (name, value) => core.canSetParam(own, node.bus, node.id, name, value));
      for (const e of r.errors) toast("error", `${e.name}: ${errorText(e.error)}`);
      setList(r.list);
      // What didn't get through stays typed in, to try again.
      const left = (x: Record<string, string>) => Object.fromEntries(Object.entries(x).filter(([k]) => r.left.includes(k)));
      if (alive.current) setEdits(left);
      else keepUnwritten(own, node, left(edits));
      setBusy(false);
      const ok = edited.length - r.left.length;
      if (ok) toast("ok", t("dronecan.written", { count: ok }));
    });
  };

  const save = async () => {
    setBusy(true);
    await run(core.canSaveParams(node.bus, node.id, false), "dronecan.saved");
    setBusy(false);
  };
  const erase = async () => {
    if (!(await ask({ key: "canErase", vars: { node: node.id }, danger: true }))) return;
    setBusy(true);
    await run(core.canSaveParams(node.bus, node.id, true), "dronecan.erased");
    setBusy(false);
  };
  const restart = async () => {
    setBusy(true);
    await run(core.canRestart(node.bus, node.id), "dronecan.restarted");
    setBusy(false);
  };

  const q = query.trim().toUpperCase();
  const shown = (list ?? []).filter((p) => !q || p.name.toUpperCase().includes(q));
  return (
    <div>
      <div className="flex items-center gap-2 px-3 py-2">
        <input
          className="input h-6 flex-1 min-w-0"
          placeholder={list ? t("dronecan.search", { count: list.length }) : t("dronecan.searchEmpty")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button className="btn h-6" disabled={loading || busy} onClick={() => void reload()} title={t("dronecan.reload")}>
          <RotateCw size={12} className={loading ? "animate-spin" : ""} />
        </button>
        <button className="btn btn-primary h-6 whitespace-nowrap" disabled={busy || dirty.length === 0 || bad.length > 0} onClick={() => void write()}>
          {t("dronecan.write", { count: dirty.length })}
        </button>
      </div>
      {loading && !list ? (
        <p className="px-3 py-2 text-[11.5px] text-dim">{t("dronecan.loadingParams")}</p>
      ) : !list ? (
        <p className="px-3 py-2 text-[11.5px] text-dim">{t("dronecan.noParams")}</p>
      ) : (
        <table className="w-full text-[12px]">
          <tbody>
            {shown.map((p) => {
              const text = edits[p.name] ?? showValue(p.value);
              const parsed = edits[p.name] === undefined ? null : parseValue(p, edits[p.name]);
              const changed = parsed?.ok && !sameValue(parsed.value, p.value);
              const lo = showValue(p.min);
              const hi = showValue(p.max);
              return (
                <tr key={p.name} className="border-b border-line/60">
                  <td className="px-3 py-1 font-mono text-[11.5px] truncate max-w-[180px]" title={p.name}>
                    {p.name}
                  </td>
                  <td className="px-1 py-1 text-end w-[110px]">
                    {p.value.type === "bool" ? (
                      <input
                        type="checkbox"
                        checked={text === "1"}
                        onChange={(e) =>
                          setEdits({
                            ...edits,
                            [p.name]: e.target.checked ? "1" : "0",
                          })
                        }
                      />
                    ) : (
                      <input
                        className={`input h-6 w-[100px] text-end num ${parsed && !parsed.ok ? "border-bad bg-bad/10" : changed ? "border-primary bg-primary-soft" : ""}`}
                        value={text}
                        title={
                          parsed && !parsed.ok
                            ? t(`dronecan.bad.${parsed.why}`, {
                                min: lo,
                                max: hi,
                              })
                            : undefined
                        }
                        onChange={(e) => setEdits({ ...edits, [p.name]: e.target.value })}
                        onKeyDown={(e) => e.key === "Escape" && setEdits(Object.fromEntries(Object.entries(edits).filter(([k]) => k !== p.name)))}
                      />
                    )}
                  </td>
                  <td className="px-3 py-1 text-dim w-[84px] num text-[10.5px] whitespace-nowrap">
                    {changed
                      ? t("dronecan.was", { value: showValue(p.value) })
                      : lo || hi
                        ? `${lo || "…"}–${hi || "…"}`
                        : p.default.type !== "empty" && !sameValue(p.default, p.value)
                          ? t("dronecan.default", {
                              value: showValue(p.default),
                            })
                          : ""}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="flex flex-wrap gap-2 px-3 py-2.5">
        <button className="btn h-6" disabled={busy || !list} onClick={() => void save()} title={t("dronecan.saveHelp")}>
          <Save size={12} className="inline -mt-px me-1" />
          {t("dronecan.save")}
        </button>
        <button className="btn h-6" disabled={busy || armed} onClick={() => void restart()} title={armed ? t("errors.armed") : undefined}>
          {t("dronecan.restart")}
        </button>
        <button className="btn btn-danger h-6" disabled={busy || armed || !list} onClick={() => void erase()}>
          {t("dronecan.erase")}
        </button>
      </div>
      <p className="px-3 pb-3 text-[10.5px] text-dim leading-relaxed">{t("dronecan.paramsHelp")}</p>
    </div>
  );
}

function NodeFirmware({ node }: { node: CanNode }) {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const fw = useCan((s) => s.state?.firmware);
  const [file, setFile] = useState<{
    path: string;
    name: string;
    size: number;
  } | null>(null);
  const mine = fw && fw.state !== "idle" && fw.bus === node.bus && fw.node === node.id;
  const running = mine && ["starting", "waiting", "sending", "finishing"].includes(fw.state);

  // Drop a .bin on the window to pick it.
  useEffect(() => {
    if (!inTauri) return;
    let un: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        if (e.payload.type !== "drop") return;
        const p = e.payload.paths.find((x) => /\.bin$/i.test(x));
        if (p) setFile({ path: p, name: p.split(/[\\/]/).pop() ?? p, size: 0 });
      })
      .then((u) => (un = u));
    return () => un?.();
  }, []);

  const pick = async () => {
    const r = await run(core.canFirmwarePick());
    if (r) setFile({ path: r[0], name: r[1], size: r[2] });
  };
  const start = async () => {
    if (!file) return;
    if (
      !(await ask({
        key: "canFirmware",
        vars: { node: node.id, file: file.name },
        danger: true,
      }))
    )
      return;
    await run(core.canFirmware(node.bus, node.id, file.path));
  };
  const i = node.info;
  return (
    <div className="px-3 py-3 space-y-3">
      <div className="grid grid-cols-[100px_1fr] gap-y-1 text-[12px]">
        <span className="text-dim">{t("dronecan.running")}</span>
        <span className="num">
          {i ? `${i.sw_major}.${i.sw_minor}` : "–"}
          {vcsHex(i?.vcs_commit) && <span className="text-dim"> · git {vcsHex(i?.vcs_commit)}</span>}
        </span>
        <span className="text-dim">{t("dronecan.hardware")}</span>
        <span className="num">{i ? `${i.hw_major}.${i.hw_minor}` : "–"}</span>
      </div>
      {!running && (
        <button
          className="w-full rounded-lg border border-dashed border-line bg-bg px-3 py-4 text-center text-[12px] text-muted hover:border-muted disabled:opacity-50"
          disabled={armed}
          onClick={() => void pick()}
        >
          <Upload size={14} className="mx-auto mb-1.5 text-dim" />
          {file ? <b className="text-fg">{file.name}</b> : t("dronecan.fwDrop")}
          <span className="block text-[10.5px] text-dim mt-1">{armed ? t("errors.armed") : t("dronecan.fwHelp")}</span>
        </button>
      )}
      {file && !running && (
        <div className="flex gap-2">
          <button className="btn btn-primary h-6" disabled={armed || !node.online} onClick={() => void start()}>
            {t("dronecan.fwStart")}
          </button>
          <button className="btn h-6" onClick={() => setFile(null)}>
            {t("dronecan.fwClear")}
          </button>
        </div>
      )}
      {mine && fw && (
        <div className="text-[11.5px]">
          <div className="flex justify-between mb-1">
            <span className={fw.state === "failed" ? "text-bad" : fw.state === "done" ? "text-ok" : ""}>
              {t(`dronecan.fw.${fw.state}`)}
              {fw.error && `: ${t(`dronecan.fwError.${fw.error}`, { defaultValue: fw.error })}`}
            </span>
            <span className="num text-dim">
              {Math.round(fw.sent / 1024)} / {Math.round(fw.size / 1024)} kB · {Math.round(fwProgress(fw.sent, fw.size) * 100)}%
            </span>
          </div>
          <div className="h-1.5 rounded bg-raised overflow-hidden">
            <div
              className={`h-full ${fw.state === "failed" ? "bg-bad" : "bg-primary"} transition-[width]`}
              style={{ width: `${fwProgress(fw.sent, fw.size) * 100}%` }}
            />
          </div>
          {running && (
            <button className="btn h-6 mt-2" onClick={() => void core.canFirmwareCancel()}>
              {t("dronecan.fwCancel")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function NodeInfoGrid({ node }: { node: CanNode }) {
  const { t } = useTranslation();
  const i = node.info;
  const rows: [string, string][] = [
    [t("dronecan.nodeId"), String(node.id)],
    [t("dronecan.bus", { n: node.bus + 1 }), ""],
    [t("dronecan.health"), node.online ? t(`dronecan.healthN.${node.status.health}`) : t("dronecan.offline")],
    [t("dronecan.mode"), t(`dronecan.modeN.${modeKey(node.status.mode)}`)],
    [t("dronecan.uptime"), fmtUptime(node.status.uptime_sec)],
    [t("dronecan.software"), i ? `${i.sw_major}.${i.sw_minor}${vcsHex(i.vcs_commit) ? ` · git ${vcsHex(i.vcs_commit)}` : ""}` : "–"],
    [t("dronecan.imageCrc"), i?.image_crc ? `0x${i.image_crc.toString(16)}` : "–"],
    [t("dronecan.hardware"), i ? `${i.hw_major}.${i.hw_minor}` : "–"],
    [t("dronecan.uniqueId"), i ? (i.unique_id.match(/.{1,4}/g) ?? []).join(" ") : "–"],
    [t("dronecan.vendorStatus"), `0x${node.status.vendor_status.toString(16).padStart(4, "0")}`],
    [t("dronecan.rate"), t("dronecan.perSecond", { n: Math.round(node.rate) })],
  ];
  return (
    <div className="grid grid-cols-[110px_1fr] gap-y-1 px-3 py-3 text-[12px]">
      {rows.flatMap(([k, v]) => [
        <span key={`${k}k`} className="text-dim">
          {k}
        </span>,
        <span key={`${k}v`} className="num break-all">
          {v}
        </span>,
      ])}
    </div>
  );
}

function PortsPanel() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const set = useCan((s) => s.set);
  const ports = canPorts(params);
  const drivers = [...new Set(ports.map((p) => p.driver).filter((d) => d > 0))].sort();
  const driverOptions = [0, 1, 2, 3]
    .filter((d) => d === 0 || params[`CAN_D${d}_PROTOCOL`] !== undefined || d === 1)
    .map((v) => ({ v, label: t(`dronecan.driver.${v}`) }));
  const bitrates = CAN_BITRATES.map((v) => ({
    v,
    label: v >= 1e6 ? isolate(`${v / 1e6} Mbit/s`) : isolate(`${v / 1e3} kbit/s`),
  }));
  const protocols = CAN_PROTOCOLS.map(([v, label]) => ({ v, label }));
  return (
    <div className="pb-4">
      <div className="px-3 pt-3 pb-1 flex items-center">
        <span className="text-[14px] font-semibold flex-1">{t("dronecan.portSettings")}</span>
        <button className="btn btn-ghost h-6 w-6 px-0" onClick={() => set({ ports: false })} title={t("dronecan.close")}>
          <X size={13} className="mx-auto" />
        </button>
      </div>
      <Notice>{t("dronecan.portsLead")}</Notice>
      {ports.map((p) => (
        <div key={p.bus}>
          <SectionTitle>{t("dronecan.port", { n: p.bus + 1 })}</SectionTitle>
          <ParamSelect name={`CAN_P${p.bus + 1}_DRIVER`} label={t("dronecan.portDriver")} options={driverOptions} />
          {p.driver > 0 && <ParamSelect name={`CAN_P${p.bus + 1}_BITRATE`} label={t("dronecan.bitrate")} options={bitrates} />}
        </div>
      ))}
      {drivers.map((d) => (
        <div key={d}>
          <SectionTitle>{t(`dronecan.driver.${d}`)}</SectionTitle>
          <ParamSelect name={`CAN_D${d}_PROTOCOL`} label={t("dronecan.protocol")} options={protocols} />
          <ParamNumber name={`CAN_D${d}_UC_NODE`} label={t("dronecan.ownNode")} help={t("dronecan.ownNodeHelp")} min={1} max={125} />
          <OutputBits name={`CAN_D${d}_UC_ESC_BM`} label={t("dronecan.escMask")} />
          <OutputBits name={`CAN_D${d}_UC_SRV_BM`} label={t("dronecan.servoMask")} />
          <ParamNumber name={`CAN_D${d}_UC_SRV_RT`} label={t("dronecan.servoRate")} unit="Hz" min={1} max={200} />
        </div>
      ))}
      <p className="px-3 pt-3 text-[10.5px] text-dim leading-relaxed">{t("dronecan.rebootHelp")}</p>
    </div>
  );
}

/** Outputs 1 to 16 of a bitmask parameter as toggles (bit 0 is output 1). */
function OutputBits({ name, label }: { name: string; label: string }) {
  const { t } = useTranslation();
  const value = useParam(name);
  if (value === undefined) return null;
  const flip = (bit: number) => void run(core.setParam(name, value ^ (1 << bit)), "params.saved", { name, value: value ^ (1 << bit) });
  return (
    <Row label={label} help={t("dronecan.maskHelp")} name={name}>
      <div className="grid grid-cols-8 gap-[3px]">
        {Array.from({ length: 16 }, (_, bit) => {
          const on = (value & (1 << bit)) !== 0;
          return (
            <button
              key={bit}
              onClick={() => flip(bit)}
              className={`w-[22px] h-[18px] rounded text-[10px] num border ${on ? "bg-primary text-primary-fg border-primary" : "border-line text-dim hover:text-fg"}`}
            >
              {bit + 1}
            </button>
          );
        })}
      </div>
    </Row>
  );
}
