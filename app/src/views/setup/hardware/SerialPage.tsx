// Serial ports (ArduPilot SERIALn_PROTOCOL, _BAUD, _OPTIONS): one row per port
// with the board's connector name, and a lock on the port that carries this
// ground station's own link. Changes apply at the next boot.
import { Fragment, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { ask, guard } from "../../../lib/safety";
import { onRebootSent } from "../../../lib/rebootWatch";
import { useApp, useVehicle } from "../../../lib/store";
import { bitList, docFor, hasBit, loadArduPilotDocs, useParamDocs, valueList, withBit } from "../../../lib/paramDocs";
import {
  AUTO_BAUD,
  BAUDS,
  boardLabel,
  boardPorts,
  fmtBaud,
  isMavlink,
  linkRole,
  needsReboot,
  notes,
  offeredBits,
  OPTION_BITS,
  portRows,
  PROTOCOLS,
  risksOf,
  snapshot,
  type Change,
  type GcsPorts,
  type PortRow,
} from "../../../lib/serialPorts";
import { SectionTitle, setParamBit } from "../../../components/ParamControls";
import { ConfirmButton } from "../../../components/VehicleActions";
import { Lead } from "../common";
import { Notice } from "./common";

/** The link's port per vehicle, found when the page opens. */
const useGcsPorts = create<{ who: string | null; gcs: GcsPorts | null; busy: boolean; failed: boolean }>(() => ({
  who: null,
  gcs: null,
  busy: false,
  failed: false,
}));

async function findLinkPort(who: string) {
  useGcsPorts.setState({ who, busy: true, failed: false });
  try {
    const gcs = await core.serialPortsGcs();
    if (useGcsPorts.getState().who === who) useGcsPorts.setState({ gcs, busy: false });
  } catch {
    if (useGcsPorts.getState().who === who) useGcsPorts.setState({ gcs: null, busy: false, failed: true });
  }
}

// The values the vehicle booted with, as far as the page knows: taken when it
// first sees the ports (once a parameter download has finished), dropped when
// parameters download again (another vehicle), and taken again when a reboot
// goes out, even with this page closed. A quick reboot (SITL, or a radio link
// that doesn't time out) downloads no parameters, so without the reboot hook
// the "Reboot to apply" banner stayed after the reboot that applied it.
const useBooted = create<{ v: Record<string, number> | null }>(() => ({ v: null }));
useApp.subscribe((s, prev) => {
  if ((s.paramProgress && !prev.paramProgress) || s.t?.sysid !== prev.t?.sysid) useBooted.setState({ v: null });
});
onRebootSent((sent) => {
  // The values the vehicle will boot with are the ones it has when the reboot goes out.
  const { params, t } = useApp.getState();
  const sysid = t?.sysid;
  const rows = portRows(params);
  sent.then(
    () => {
      if (useApp.getState().t?.sysid === sysid && !useApp.getState().paramProgress) useBooted.setState({ v: rows.length ? snapshot(rows) : null });
    },
    () => {},
  );
});

export function SerialPage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const sysid = useApp((s) => s.t?.sysid);
  const fw = useApp((s) => s.t?.firmware);
  const armed = useVehicle((v) => v.armed, false);
  const { gcs, busy, failed } = useGcsPorts();
  const docs = useParamDocs((s) => s.params);
  const [unlocked, setUnlocked] = useState<number | null>(null);
  const [open, setOpen] = useState<number | null>(null);

  const who = `${sysid}:${fw}`;
  useEffect(() => {
    if (fw !== "ardupilot" || !sysid) return;
    void loadArduPilotDocs(who);
    if (useGcsPorts.getState().who !== who) void findLinkPort(who);
  }, [who, fw, sysid]);

  const rows = portRows(params);
  const booted = useBooted((s) => s.v);
  // Mid-download, params still hold the previous set: wait for the new one.
  const downloading = useApp((s) => !!s.paramProgress);
  useEffect(() => {
    if (!booted && !downloading && rows.length) useBooted.setState({ v: snapshot(rows) });
  });
  const pending = booted ? needsReboot(rows, booted) : [];
  const names = boardPorts(gcs?.board_name, gcs?.board_id);
  const board = boardLabel(gcs?.board_name, gcs?.board_id);

  const protoDoc = docFor(docs, "SERIAL1_PROTOCOL");
  const protocols = valueList(protoDoc).length ? valueList(protoDoc) : PROTOCOLS.map(([v, label]) => ({ v, label }));
  const bauds = BAUDS.map(([v]) => ({ v, label: fmtBaud(v) }));
  const optDoc = docFor(docs, "SERIAL1_OPTIONS");
  const bits = bitList(optDoc).length ? bitList(optDoc) : OPTION_BITS.map(([bit, label]) => ({ bit, label }));

  /** `flip`: the one option bit that was pressed, stored on its own so quick clicks keep each other's. */
  const write = async (c: Change, flip?: { bit: number; on: boolean }) => {
    const risks = risksOf(c, rows, gcs);
    const port = portName(c.n);
    for (const r of risks) {
      if (!(await ask({ key: `serial.${r}`, vars: { port }, danger: true }))) return;
    }
    const name = `SERIAL${c.n}_${c.field.toUpperCase()}`;
    await guard({ kind: "params", count: 1 }, () =>
      flip ? setParamBit(name, flip.bit, flip.on) : run(core.setParam(name, c.value), "params.saved", { name, value: c.value }),
    );
    // One change per unlock: the port locks again.
    if (risks.includes("cutsLink")) setUnlocked(null);
  };

  const portName = (n: number) => {
    const c = names?.[n]?.connector;
    return c ? `SERIAL${n} (${c})` : `SERIAL${n}`;
  };
  const channelOf = (n: number) => gcs?.channels.indexOf(n) ?? -1;

  return (
    <div>
      <SectionTitle>{t("setup.pages.serial")}</SectionTitle>
      <Lead>{t("serial.lead")}</Lead>

      <div className="mx-3 mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-dim">
        <span>
          {t("serial.board")} <b className="text-fg font-medium">{board ?? t("serial.unknownBoard")}</b>
        </span>
        <span>
          {t("serial.thisLink")}{" "}
          <b className="text-fg font-medium">
            {busy ? t("serial.finding") : failed ? t("serial.notFound") : gcs && gcs.ports.length ? gcs.ports.map(portName).join(", ") : t("serial.notFound")}
          </b>
          {gcs && !busy && <span className="ms-1">· {t(`serial.found.${gcs.found}`)}</span>}
        </span>
        <button className="btn h-5 px-2 text-[10.5px]" disabled={busy} onClick={() => void findLinkPort(who)}>
          {t("serial.checkAgain")}
        </button>
      </div>

      {gcs?.found === "unknown" && !busy && <Notice tone="warn">{t("serial.unknownHelp")}</Notice>}
      {notes(rows).map((n) => (
        <Notice key={n} tone="warn">
          {t(`serial.note.${n}`)}
        </Notice>
      ))}
      {pending.length > 0 && (
        <div className="mx-3 mb-2 px-2.5 py-1.5 rounded border border-primary/50 bg-primary-soft flex items-center gap-2 text-[11.5px]">
          <span className="flex-1">{t("serial.rebootPending", { ports: pending.map(portName).join(", ") })}</span>
          <ConfirmButton className="btn h-6 shrink-0" disabled={armed} confirmText={t("serial.rebootConfirm")} onConfirm={() => run(core.reboot(), "actions.rebooting")}>
            {t("serial.reboot")}
          </ConfirmButton>
        </div>
      )}

      <div className="mx-3 rounded-lg border border-line overflow-x-auto" data-scroll>
        {/* As wide as its columns need: in a small window it scrolls sideways. */}
        <div className="min-w-min">
          <div className="grid grid-cols-[92px_74px_minmax(150px,1fr)_120px_minmax(110px,0.8fr)_96px] gap-x-2 items-center px-2 py-1 bg-panel text-[10px] text-dim uppercase tracking-wider">
            <span>{t("serial.port")}</span>
            <span>{t("serial.connector")}</span>
            <span>{t("serial.protocol")}</span>
            <span>{t("serial.baud")}</span>
            <span>{t("serial.options")}</span>
            <span />
          </div>
          {rows.map((r) => (
            <Fragment key={r.n}>
              <PortLine
                row={r}
                name={names?.[r.n]}
                role={linkRole(r.n, r.protocol, gcs)}
                channel={isMavlink(r.protocol) ? channelOf(r.n) : -1}
                pending={pending.includes(r.n)}
                unlocked={unlocked === r.n}
                setUnlocked={(on) => setUnlocked(on ? r.n : null)}
                optionsOpen={open === r.n}
                toggleOptions={() => setOpen(open === r.n ? null : r.n)}
                protocols={protocols}
                bauds={bauds}
                bits={bits}
                write={(c) => void write(c)}
              />
              {open === r.n && r.options !== undefined && (
                <OptionsEditor
                  value={r.options}
                  bits={offeredBits(bits, r.options, params)}
                  locked={linkRole(r.n, r.protocol, gcs) === "this" && unlocked !== r.n}
                  onFlip={(bit, on) => void write({ n: r.n, field: "options", value: withBit(r.options!, bit, on) }, { bit, on })}
                />
              )}
            </Fragment>
          ))}
        </div>
      </div>
      <p className="mx-3 mt-2 text-[10.5px] text-dim leading-relaxed">{t("serial.footer")}</p>
    </div>
  );
}

interface LineProps {
  row: PortRow;
  name: { uart: string; connector?: string } | undefined;
  role: "this" | "maybe" | null;
  channel: number;
  pending: boolean;
  unlocked: boolean;
  setUnlocked: (on: boolean) => void;
  optionsOpen: boolean;
  toggleOptions: () => void;
  protocols: { v: number; label: string }[];
  bauds: { v: number; label: string }[];
  bits: { bit: number; label: string }[];
  write: (c: Change) => void;
}

function PortLine({ row, name, role, channel, pending, unlocked, setUnlocked, optionsOpen, toggleOptions, protocols, bauds, bits, write }: LineProps) {
  const { t } = useTranslation();
  const locked = role === "this" && !unlocked;
  const proto = protocols.some((o) => o.v === row.protocol) ? protocols : [{ v: row.protocol, label: String(row.protocol) }, ...protocols];
  const baudKnown = row.baud === undefined || bauds.some((o) => o.v === row.baud);
  const off = row.protocol === -1 || row.protocol === 0;
  const autoBaud = AUTO_BAUD.has(row.protocol);
  const set = row.options === undefined ? [] : bits.filter((b) => hasBit(row.options!, b.bit)).map((b) => b.label);
  return (
    <div
      className={`grid grid-cols-[92px_74px_minmax(150px,1fr)_120px_minmax(110px,0.8fr)_96px] gap-x-2 items-center px-2 py-1 border-t border-line/60 text-[12px] ${
        role === "this" ? "bg-primary-soft/60" : ""
      } ${off ? "text-dim" : ""}`}
    >
      <div className="leading-tight min-w-0">
        <div className="num font-medium">
          SERIAL{row.n}
          {pending && <span className="ms-1 text-primary" title={t("serial.pendingOne")}>●</span>}
        </div>
        <div className="text-[10px] text-dim truncate">
          {name?.uart || " "}
          {channel >= 0 && <span title={t("serial.channelHelp")}> · ch {channel}</span>}
        </div>
      </div>
      <div>{name?.connector ? <span className="px-1.5 py-px rounded bg-raised text-[10.5px] font-medium">{name.connector}</span> : <span className="text-dim">–</span>}</div>
      <select
        className="input pe-6 min-w-0 disabled:opacity-70"
        value={row.protocol}
        disabled={locked}
        onChange={(e) => write({ n: row.n, field: "protocol", value: Number(e.target.value) })}
      >
        {proto.map((o) => (
          <option key={o.v} value={o.v}>
            {o.label}
          </option>
        ))}
      </select>
      {row.baud === undefined ? (
        <span className="text-dim">–</span>
      ) : (
        <select
          className={`input pe-6 min-w-0 num disabled:opacity-70 ${autoBaud ? "opacity-60" : ""}`}
          value={row.baud}
          disabled={locked}
          title={autoBaud ? t("serial.autoBaud") : undefined}
          onChange={(e) => write({ n: row.n, field: "baud", value: Number(e.target.value) })}
        >
          {!baudKnown && <option value={row.baud}>{fmtBaud(row.baud)}</option>}
          {bauds.map((o) => (
            <option key={o.v} value={o.v}>
              {o.label}
            </option>
          ))}
        </select>
      )}
      {row.options === undefined ? (
        <span className="text-dim">–</span>
      ) : (
        <button
          className={`text-start truncate rounded px-1.5 h-6 border ${optionsOpen ? "border-primary" : "border-line"} hover:border-muted`}
          title={set.join(", ") || t("serial.noOptions")}
          onClick={toggleOptions}
        >
          {set.length === 0 ? <span className="text-dim">{t("serial.noOptions")}</span> : set.length === 1 ? set[0] : `${set[0]} +${set.length - 1}`}
        </button>
      )}
      <div className="flex justify-end">
        {role === "this" && (
          <button
            className={`flex items-center gap-1 h-6 px-1.5 rounded text-[10.5px] font-medium ${locked ? "text-primary" : "text-warn"}`}
            title={t(locked ? "serial.lockedHelp" : "serial.unlockedHelp")}
            onClick={() => setUnlocked(locked)}
          >
            <LockIcon open={!locked} />
            {t("serial.thisLinkChip")}
          </button>
        )}
        {role === "maybe" && (
          <span className="text-[10.5px] text-warn" title={t("serial.maybeHelp")}>
            {t("serial.maybeChip")}
          </span>
        )}
      </div>
    </div>
  );
}

function OptionsEditor({ value, bits, locked, onFlip }: { value: number; bits: { bit: number; label: string }[]; locked: boolean; onFlip: (bit: number, on: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <div className="border-t border-line/60 bg-panel px-3 py-2">
      {locked && <p className="text-[10.5px] text-dim mb-1">{t("serial.lockedHelp")}</p>}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-x-3 gap-y-0.5">
        {bits.map((b) => (
          <label key={b.bit} className="flex items-center gap-1.5 text-[11.5px] min-w-0" title={b.label}>
            <input type="checkbox" disabled={locked} checked={hasBit(value, b.bit)} onChange={(e) => onFlip(b.bit, e.target.checked)} />
            <span className="num text-dim w-4 text-end">{b.bit}</span>
            <span className="truncate">{b.label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

function LockIcon({ open }: { open: boolean }) {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
      <rect x="3" y="7" width="10" height="7.5" rx="1.5" />
      <path d={open ? "M5.5 7V4.8a2.5 2.5 0 0 1 4.9-.7" : "M5.5 7V4.8a2.5 2.5 0 0 1 5 0V7"} />
    </svg>
  );
}
