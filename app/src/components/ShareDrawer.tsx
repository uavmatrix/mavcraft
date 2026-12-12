// Share drawer: make a private, read-only link to this view (map, vehicles,
// missions) that anyone can open in a browser, and see who is watching.
// Picked layout B: link, QR, viewers and Stop on top; what to share below.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  Clock,
  Copy,
  Eye,
  Lock,
  Plus,
  RefreshCw,
  Share2,
  Square,
  Users,
} from "lucide-react";
import qrcode from "qrcode-generator";
import { Row, SectionTitle } from "./ParamControls";
import { useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import { useApp } from "../lib/store";
import {
  SHARE_HOURS,
  extendShare,
  isSharing,
  pushOpts,
  startShare,
  startShareBridge,
  stopShare,
  timeLeft,
  useShare,
  useSharePrefs,
  type ShareShow,
} from "../lib/share";

const SHOW_KEYS: (keyof ShareShow)[] = [
  "position",
  "flight",
  "status",
  "mission",
  "home",
];

/** The link as a QR code, drawn as one SVG path (no HTML injection). */
function Qr({ text, size = 112 }: { text: string; size?: number }) {
  const { d, n } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++)
      for (let c = 0; c < n; c++)
        if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return { d, n };
  }, [text]);
  return (
    <svg
      width={size}
      height={size}
      viewBox={`-2 -2 ${n + 4} ${n + 4}`}
      className="shrink-0 rounded-md bg-white"
      shapeRendering="crispEdges"
      data-testid="share-qr"
    >
      <path d={d} fill="#111" />
    </svg>
  );
}

function useTick(ms: number) {
  const [, set] = useState(0);
  useEffect(() => {
    const id = setInterval(() => set((x) => x + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
}

export function ShareDrawer() {
  const { t } = useTranslation();
  const p = useSharePrefs();
  const info = useShare((s) => s.info);
  const busy = useShare((s) => s.busy);
  const error = useShare((s) => s.error);
  const vehicles = useFleet((s) => s.vehicles);
  const [copied, setCopied] = useState(false);
  const sharing = isSharing(info);
  useTick(1000);
  useEffect(() => startShareBridge(), []);
  // Changes take effect at once while sharing.
  useEffect(() => {
    if (sharing) pushOpts();
  }, [p, sharing]);

  const copy = () => {
    if (!info?.link) return;
    void navigator.clipboard?.writeText(info.link).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  const picked = (sysid: number) => p.all || p.vehicles.includes(sysid);
  const togglePick = (sysid: number) => {
    const now = p.all ? vehicles.map((v) => v.sysid) : p.vehicles;
    const next = now.includes(sysid)
      ? now.filter((x) => x !== sysid)
      : [...now, sysid];
    p.set({ all: false, vehicles: next });
  };
  const sharedCount = p.all
    ? vehicles.length
    : vehicles.filter((v) => p.vehicles.includes(v.sysid)).length;

  return (
    <div data-testid="share-drawer">
      {sharing && info?.link ? (
        <div className="px-3 py-3 border-b border-line bg-bad/5">
          <div className="flex items-center gap-2 mb-2.5">
            <span className="inline-flex items-center gap-1.5 h-[20px] px-2 rounded-[5px] bg-bad text-white text-[10.5px] font-bold tracking-wider">
              <i className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
              {info.status.live ? t("share.live") : t("share.reconnecting")}
            </span>
            <b className="text-sm truncate">
              {p.title.trim() || t("share.untitled")}
            </b>
            <span className="ms-auto text-[11.5px] text-dim inline-flex items-center gap-1 whitespace-nowrap">
              <Clock size={12} />
              {t("share.left", { time: timeLeft(info.status.expiresAt) })}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <code
              className="flex-1 min-w-0 truncate text-[11.5px] num px-2 py-1.5 rounded-md border border-line bg-bg"
              title={info.link}
              data-testid="share-link"
            >
              {info.link.replace(/^https?:\/\//, "")}
            </code>
            <button
              className="btn btn-primary h-[28px] px-2.5 text-xs"
              onClick={copy}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? t("share.copied") : t("share.copy")}
            </button>
          </div>
          <div className="flex gap-3 mt-3 items-center">
            <Qr text={info.link} />
            <div className="flex-1 min-w-0">
              <div
                className="inline-flex items-center gap-1.5 text-sm font-semibold"
                data-testid="share-viewers"
              >
                <Users size={14} />
                {t("share.watching", { count: info.status.viewers })}
              </div>
              <p className="text-[11px] text-dim mt-1.5 leading-snug">
                {t("share.howTo")}
              </p>
              {!info.status.live && info.status.problem && (
                <p className="text-[11px] text-warn mt-1">
                  {t("share.cantReach")}
                </p>
              )}
            </div>
          </div>
          <div className="flex gap-1.5 mt-3">
            <button
              className="btn h-[26px] px-2 text-xs"
              disabled={busy}
              onClick={() => void extendShare(3600)}
            >
              <Plus size={12} />
              {t("share.addHour")}
            </button>
            <button
              className="btn h-[26px] px-2 text-xs"
              disabled={busy}
              title={t("share.newLinkHelp")}
              onClick={() => void startShare()}
            >
              <RefreshCw size={12} />
              {t("share.newLink")}
            </button>
            <button
              className="btn h-[26px] px-2 text-xs ms-auto text-bad border-bad/50 hover:bg-bad/10"
              disabled={busy}
              onClick={() => void stopShare()}
              data-testid="share-stop"
            >
              <Square size={10} fill="currentColor" />
              {t("share.stop")}
            </button>
          </div>
        </div>
      ) : (
        <div className="px-3 py-3 border-b border-line">
          {info?.status.ended && (
            <p className="text-xs text-dim mb-2">
              {t(`share.ended.${info.status.ended}`)}
            </p>
          )}
          <p className="text-xs text-muted leading-snug mb-3">
            {t("share.intro")}
          </p>
          <button
            className="btn btn-primary w-full h-[30px] text-sm"
            disabled={busy || sharedCount === 0}
            onClick={() => void startShare()}
            data-testid="share-start"
          >
            <Share2 size={14} />
            {busy ? t("share.starting") : t("share.start")}
          </button>
        </div>
      )}
      {error && (
        <p className="px-3 pt-2 text-xs text-bad">
          {t(`share.error.${error}`)}
        </p>
      )}

      <SectionTitle>{t("share.titleLabel")}</SectionTitle>
      <div className="px-3 pb-2">
        <input
          className="input w-full text-sm"
          maxLength={80}
          placeholder={t("share.titlePlaceholder")}
          value={p.title}
          onChange={(e) => p.set({ title: e.target.value })}
        />
      </div>

      <SectionTitle>
        {t("share.vehicles")}{" "}
        <span className="normal-case tracking-normal font-normal">
          · {t("share.vehiclesCount", { n: sharedCount, of: vehicles.length })}
        </span>
      </SectionTitle>
      {vehicles.length === 0 && (
        <p className="px-3 pb-2 text-xs text-dim">{t("share.noVehicles")}</p>
      )}
      {vehicles.length > 1 && (
        <Row label={t("share.allVehicles")}>
          <input
            type="checkbox"
            checked={p.all}
            onChange={(e) =>
              p.set({
                all: e.target.checked,
                vehicles: e.target.checked ? [] : vehicles.map((v) => v.sysid),
              })
            }
          />
        </Row>
      )}
      {vehicles.map((v) => (
        <label
          key={v.sysid}
          className="flex items-center gap-2 px-3 py-1.5 border-b border-line/60 text-sm cursor-pointer"
        >
          <input
            type="checkbox"
            checked={picked(v.sysid)}
            onChange={() => togglePick(v.sysid)}
          />
          <i
            className="w-2.5 h-2.5 rounded-full"
            style={{ background: vehicleColor(v.sysid) }}
          />
          <span className="truncate">{vehicleName(v.sysid)}</span>
          <span className="ms-auto text-xs text-dim">{v.mode}</span>
        </label>
      ))}

      <SectionTitle>{t("share.show")}</SectionTitle>
      {SHOW_KEYS.map((k) => (
        <label
          key={k}
          className="flex items-start gap-2 px-3 py-1.5 border-b border-line/60 text-sm cursor-pointer"
        >
          <input
            type="checkbox"
            className="mt-0.5"
            checked={p[k]}
            onChange={(e) => p.set({ [k]: e.target.checked })}
          />
          <span>
            {t(`share.what.${k}`)}
            <small className="block text-[11px] text-dim">
              {t(`share.what.${k}Help`)}
            </small>
          </span>
        </label>
      ))}

      <label className="flex items-start gap-2 px-3 py-1.5 border-b border-line/60 text-sm cursor-pointer">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={p.video}
          onChange={(e) => p.set({ video: e.target.checked })}
          data-testid="share-video"
        />
        <span>
          {t("share.what.video")}
          <small className="block text-[11px] text-dim">
            {t("share.what.videoHelp")}
          </small>
        </span>
      </label>

      <SectionTitle>{t("share.expires")}</SectionTitle>
      <div className="px-3 pb-2">
        <div className="seg" aria-disabled={sharing || undefined}>
          {SHARE_HOURS.map((h) => (
            <button
              key={h}
              data-on={p.hours === h}
              disabled={sharing}
              onClick={() => p.set({ hours: h })}
            >
              {t("share.hours", { count: h })}
            </button>
          ))}
        </div>
      </div>
      <Row label={t("share.maxViewers")} help={t("share.maxViewersHelp")}>
        <select
          className="input w-20 text-xs"
          value={p.maxViewers}
          disabled={sharing}
          onChange={(e) => p.set({ maxViewers: Number(e.target.value) })}
        >
          {[5, 10, 25, 50, 100].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </Row>
      <label className="flex items-start gap-2 px-3 py-1.5 border-b border-line/60 text-sm cursor-pointer">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={p.keep}
          disabled={sharing}
          onChange={(e) => p.set({ keep: e.target.checked })}
        />
        <span>
          {t("share.keep")}
          <small className="block text-[11px] text-dim">
            {t("share.keepHelp")}
          </small>
        </span>
      </label>

      <div className="m-3 p-2.5 rounded-md border border-line text-[11px] text-dim leading-snug flex gap-2">
        <Lock size={13} className="shrink-0 mt-0.5 text-ok" />
        <span>{t("share.privacy")}</span>
      </div>
      <div className="mx-3 mb-3 text-[11px] text-dim flex gap-2">
        <Eye size={13} className="shrink-0 mt-0.5" />
        <span>{t("share.viewOnly")}</span>
      </div>
    </div>
  );
}

/** Top bar chip while sharing: red "Sharing · N"; opens the Share drawer. */
export function SharingChip() {
  const { t } = useTranslation();
  const info = useShare((s) => s.info);
  useEffect(() => startShareBridge(), []);
  if (!isSharing(info) || !info) return null;
  return (
    <button
      data-drawer-tabs
      data-testid="sharing-chip"
      className="inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-bad text-white text-xs font-bold hover:brightness-110"
      title={t("share.chipHelp")}
      onClick={() => useApp.getState().openDrawer("share")}
    >
      <i
        className={`w-1.5 h-1.5 rounded-full bg-white ${info.status.live ? "animate-pulse" : "opacity-50"}`}
      />
      {t("share.chip", { count: info.status.viewers })}
    </button>
  );
}
