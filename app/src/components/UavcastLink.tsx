// UAVcast direct link: connect to a UAVcast-Pro drone by its Connect ID over
// 4G/5G or any network, with no port forwarding or VPN. Nothing here contacts
// a UAVmatrix server until the user connects or asks for this computer's ID.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy, Globe, LayoutDashboard, Link2, ScanLine, Trash2, Video } from "lucide-react";
import { core } from "../lib/core";
import { connectAnother, connectTo } from "../lib/connectTo";
import { errorText, run } from "../lib/actions";
import { useApp } from "../lib/store";
import { useFleet } from "../lib/fleet";
import { makeMain } from "../lib/video";
import { isMobile } from "../lib/platform";
import { qrCamera, scanDroneQr } from "../lib/qrScan";
import { removeConnection } from "../lib/removeConnection";
import { UAVLINK_PREFIX, droneBrand, useDefaultBrand, droneName, linkSummary, parseConnectId, rememberDrone, shortId, useUavLinkFor } from "../lib/uavlink";

const TONE_DOT = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad" } as const;

/** Copies the approval code (digits only; UAVcast accepts it with or without the space). */
function CopyCode({ code }: { code: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="btn btn-ghost h-7 px-2 gap-1 text-[11px] shrink-0"
      title={t("uavlink.copyCode")}
      onClick={() => {
        void navigator.clipboard?.writeText(code).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
      {copied ? t("uavlink.copied") : t("uavlink.copy")}
    </button>
  );
}

/** "123456" as "123 456", easier to compare by eye. */
export const formatCode = (code: string) => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

/**
 * Connect to a drone. While something is already connected, the drone is added
 * next to it as one more link, so several drones can fly from one MavCraft.
 * Each link is its own connection to that one drone, approved on that drone.
 */
async function connectDrone(id: string, name: string) {
  rememberDrone(id, name);
  const url = `${UAVLINK_PREFIX}${id}`;
  const s = useApp.getState();
  if (s.connected && !s.demo) await connectAnother(url);
  else await connectTo(url);
}

/** Connect IDs of the drones with a direct link open now. */
function useOpenDrones(): Set<string> {
  const s = useApp();
  const links = useFleet((f) => f.links);
  if (!s.connected) return new Set();
  const urls = links.length ? links : s.linkUrl ? [s.linkUrl] : [];
  return new Set(urls.filter((u) => u.startsWith(UAVLINK_PREFIX)).map((u) => u.slice(UAVLINK_PREFIX.length)));
}

/** This computer's Connect ID: what the drone's owner sees when approving it. */
function MyId() {
  const { t } = useTranslation();
  const [id, setId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!id) {
    return (
      <button
        className="btn btn-ghost h-6 px-1.5 text-[10.5px] text-dim"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            setId(await core.uavlinkMyId());
          } catch (e) {
            useApp.getState().toast("error", errorText(e));
          }
          setBusy(false);
        }}
      >
        {t("uavlink.showMyId")}
      </button>
    );
  }
  return (
    <span className="flex items-center gap-1.5 text-[10.5px] text-dim min-w-0">
      <span className="truncate">
        {t("uavlink.myId")} <span className="num text-muted">{shortId(id)}</span>
      </span>
      <button
        className="btn btn-ghost h-6 w-6 p-0 shrink-0"
        title={t("uavlink.copyMyId")}
        onClick={() => {
          void navigator.clipboard?.writeText(id).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
      </button>
    </span>
  );
}

/**
 * The Connect section's direct link part: paste an ID, or pick a saved drone.
 * `takesLink`: a connect link's ID goes here. The drawer can hold this form twice, one
 * of them in a closed section, where nobody would see it.
 */
export function UavcastConnect({ onDone, takesLink = true }: { onDone?: () => void; takesLink?: boolean } = {}) {
  const { t } = useTranslation();
  const s = useApp();
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  // A Connect ID handed in by a `uavcast-link:` deep link: shown for the user
  // to review and confirm. Only the ID comes from a link, never a name, and we
  // never connect on our own. It stays in the store until it is used or changed,
  // because the form is made anew when a vehicle connects in the meantime (the
  // links of last time, reopened just after the start).
  const prefill = useFleet((f) => f.addDronePrefill);
  const linked = takesLink ? prefill : null;
  const shown = linked ?? text;
  const setShown = (v: string) => {
    setText(v);
    if (linked) useFleet.getState().set({ addDronePrefill: null });
  };
  const id = parseConnectId(shown);
  const open = useOpenDrones();
  const adding = s.connected && !s.demo;
  const saved = s.settings.uavcastDrones.filter((d) => !open.has(d.id));
  const label = adding ? t("uavlink.add") : t("link.connect");
  const brand = useDefaultBrand();
  return (
    <div className="px-3 pt-1 pb-2">
      {/* Phone/tablet: the QR code on the drone's Remote Access page, before typing its ID. */}
      {isMobile && qrCamera() && (
        <div className="pb-3">
          <button
            className="btn btn-primary w-full h-8 gap-1.5"
            data-touch
            data-scan-qr
            disabled={busy}
            onClick={async () => {
              const r = await scanDroneQr();
              if (typeof r === "string") {
                if (r !== "cancelled") s.toast(r === "denied" ? "warn" : "error", t(`uavlink.scan.${r}`, { brand }));
                return;
              }
              setShown("");
              setBusy(true);
              await connectDrone(r.id, name || r.name);
              setBusy(false);
              setName("");
              onDone?.();
            }}
          >
            <ScanLine size={14} />
            {t("uavlink.scan.button")}
          </button>
          <p className="pt-1.5 text-[10.5px] text-dim">{t("uavlink.scanHelp", { brand })}</p>
        </div>
      )}
      <p className="pb-2 text-[10.5px] text-dim">{t("uavlink.help", { brand })}</p>
      <input
        className="input w-full num text-xs"
        placeholder={t("uavlink.idPlaceholder")}
        aria-label={t("uavlink.connectId")}
        spellCheck={false}
        value={shown}
        onChange={(e) => setShown(e.target.value)}
      />
      {shown.trim() && !id && <p className="pt-1 text-[10.5px] text-bad">{t("uavlink.badId")}</p>}
      <div className="flex gap-2 pt-1.5">
        <input className="input flex-1 text-xs" placeholder={t("uavlink.namePlaceholder")} aria-label={t("uavlink.name")} value={name} onChange={(e) => setName(e.target.value)} />
        <button
          className="btn btn-primary h-8 gap-1.5"
          disabled={!id || busy}
          onClick={async () => {
            if (!id) return;
            // The link is used now: "Add vehicle" doesn't open for it once this one is connected.
            setShown(shown);
            setBusy(true);
            await connectDrone(id, name);
            setBusy(false);
            setText("");
            setName("");
            onDone?.();
          }}
        >
          <Link2 size={13} />
          {label}
        </button>
      </div>
      {adding && <p className="pt-1 text-[10.5px] text-dim">{t("uavlink.addHelp")}</p>}
      {saved.length > 0 && (
        <div className="pt-2">
          {saved.map((d) => (
            <div key={d.id} className="flex items-center gap-2 py-1">
              <Globe size={13} className="shrink-0 text-dim" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm truncate">{droneName(d.id)}</span>
                <span className="block text-[10.5px] text-dim num truncate">{shortId(d.id)}</span>
              </span>
              <button className="btn btn-ghost h-6 w-6 p-0" title={t("uavlink.forget")} onClick={() => void removeConnection(`${UAVLINK_PREFIX}${d.id}`)}>
                <Trash2 size={12} />
              </button>
              <button className="btn h-6" onClick={() => void connectDrone(d.id, d.name).then(() => onDone?.())}>
                {label}
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="pt-1.5">
        <MyId />
      </div>
    </div>
  );
}

/** The row's state with "Direct" in green and "Relay" in amber when it starts with the path. */
export function PathWord({ sum, state }: { sum: ReturnType<typeof linkSummary>; state: string }) {
  if (!sum.path || !sum.pathLabel || !state.startsWith(sum.pathLabel)) return <>{state}</>;
  return (
    <>
      <span className={sum.path === "direct" ? "text-ok" : "text-warn"} data-path={sum.path}>
        {sum.pathLabel}
      </span>
      {state.slice(sum.pathLabel.length)}
    </>
  );
}

/** Label for a `uavlink:` URL in the status card and recent links. */
export function UavlinkLabel({ url, live }: { url: string; live?: boolean }) {
  const { t } = useTranslation();
  const id = url.slice(UAVLINK_PREFIX.length);
  const link = useUavLinkFor(live ? id : null);
  const sum = live ? linkSummary(link) : null;
  return (
    <span className="flex items-center gap-2 min-w-0 flex-1" title={url}>
      <Globe size={13} className="shrink-0 text-dim" />
      <span className="min-w-0">
        <span className="block text-sm truncate">{t("uavlink.label", { brand: droneBrand(id), name: droneName(id) })}</span>
        {sum && (
          <span className="flex items-center gap-1.5 text-[10.5px] text-dim truncate">
            <i className={`w-1.5 h-1.5 rounded-full shrink-0 ${TONE_DOT[sum.tone]}`} />
            <PathWord sum={sum} state={sum.text} />
          </span>
        )}
      </span>
    </span>
  );
}

/** Under a UAVcast link: approval, errors and, with `buttons`, dashboard and cameras. */
export function UavlinkDetails({ url, buttons = true }: { url: string; buttons?: boolean }) {
  const { t } = useTranslation();
  const id = url.slice(UAVLINK_PREFIX.length);
  const link = useUavLinkFor(id);
  const videoUrl = useApp((s) => (s.settings.videoAutoStart ? s.settings.videoUrl : null));
  if (!link) return null;
  return (
    <div className="px-3 pb-2 pt-1 text-[10.5px] text-dim">
      {link.state === "connected" && link.access === "pending" && (
        <div className="pb-2">
          <p className="pb-1.5 text-warn">{t("uavlink.pendingHelp", { brand: droneBrand(id) })}</p>
          {link.approvalCode && (
            <div className="rounded-md border border-warn/50 bg-warn/10 px-3 py-2">
              <span className="block text-[10.5px] text-muted">{t("uavlink.codeLabel")}</span>
              <span className="flex items-center gap-2">
                <b className="block num text-2xl tracking-[0.12em] text-fg select-text cursor-text" aria-label={t("uavlink.codeLabel")}>
                  {formatCode(link.approvalCode)}
                </b>
                <CopyCode code={link.approvalCode} />
              </span>
              <span className="block pt-1 text-[10.5px] text-muted">{t("uavlink.codeHint")}</span>
            </div>
          )}
        </div>
      )}
      {link.access === "denied" && <p className="pb-1.5 text-bad">{t("uavlink.deniedHelp", { brand: droneBrand(id) })}</p>}
      {link.state === "connecting" && link.error && <p className="pb-1.5">{t("uavlink.lastError", { error: link.error })}</p>}
      {buttons && link.access === "granted" && (
        <div className="flex flex-wrap gap-1.5">
          {link.dashboardUrl && (
            <button className="btn h-6 gap-1" onClick={() => void run(core.uavlinkOpenDashboard(id, t("uavlink.dashboardTitle", { brand: droneBrand(id), name: droneName(id) })))}>
              <LayoutDashboard size={12} />
              {t("uavlink.dashboard", { brand: droneBrand(id) })}
            </button>
          )}
          {link.videoUrls.map((v, i) =>
            !link.camerasActive[i] || videoUrl === v ? null : (
              <button key={v} className="btn h-6 gap-1" onClick={() => makeMain(v)}>
                <Video size={12} />
                {t("uavlink.showCamera", { n: i + 1 })}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}
