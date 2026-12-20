// The install (and update) dialog: who made the plugin, each permission in
// plain words with its risk colour, and, for community plugins, the risk
// warning the pilot must tick before Install works. A plugin that can fly
// the drone carries the red badge and asks for its own tick. A full-access
// plugin (a program with the pilot's full rights on this computer) carries
// the biggest label, "Full access to this computer", and asks for a tick of
// its own that it can do anything the user's account can.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { BadgeCheck, Plug, ShieldAlert, TriangleAlert } from "lucide-react";
import { addedPerms, flies, fullAccess, install, SIM_ONLY, pluginName, sortedPerms, RISK, type Listing, type Manifest, type Permission } from "../lib/plugins";

const RISK_DOT = { low: "bg-ok", medium: "bg-warn", high: "bg-bad", full: "bg-bad ring-2 ring-bad/40" } as const;

interface Ask {
  listing: Listing;
  /** Installing this version (the update's for an update). */
  manifest: Manifest;
  update: boolean;
}

export const useInstallAsk = create<{ ask: Ask | null; set: (a: Ask | null) => void }>((set) => ({ ask: null, set: (ask) => set({ ask }) }));

/** Open the dialog for a listing: install it, or update it to the registry's newer version. */
export function askInstall(l: Listing) {
  const update = !!l.installed && !!l.update;
  useInstallAsk.getState().set({ listing: l, manifest: update ? l.update! : l.manifest, update });
}

export function FliesBadge({ small }: { small?: boolean }) {
  const { t } = useTranslation();
  const badge = (
    <span className={`inline-flex items-center rounded-full border border-bad/70 bg-bad/12 text-bad font-semibold whitespace-nowrap ${small ? "px-1.5 text-[9.5px] h-4" : "px-2 text-[10.5px] h-5"}`} data-testid="flies-badge">
      {t("plugins.flies")}
    </span>
  );
  if (!SIM_ONLY) return badge;
  return (
    <span className="inline-flex items-center gap-1">
      {badge}
      <span className={`inline-flex items-center rounded-full border border-warn/70 bg-warn/12 text-warn font-semibold whitespace-nowrap ${small ? "px-1.5 text-[9.5px] h-4" : "px-2 text-[10.5px] h-5"}`} title={t("plugins.simOnlyText")} data-testid="sim-only-badge">
        {t("plugins.simOnlyBadge")}
      </span>
    </span>
  );
}

/** The biggest label: the plugin runs a program with the pilot's full rights on this computer. */
export function FullAccessBadge({ small }: { small?: boolean }) {
  const { t } = useTranslation();
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full bg-bad text-white font-bold whitespace-nowrap ${small ? "px-1.5 text-[9.5px] h-4" : "px-2.5 text-[11px] h-6"}`}
      title={t("plugins.fullAccessText")}
      data-testid="full-access-badge"
    >
      <TriangleAlert size={small ? 10 : 12} strokeWidth={2.4} />
      {t("plugins.fullAccess")}
    </span>
  );
}

export function SourceBadge({ l }: { l: Listing }) {
  const { t } = useTranslation();
  if (l.unverified) return <span className="text-warn text-[10.5px] font-semibold">{t("plugins.unverified")}</span>;
  if (l.section === "official")
    return (
      <span className="inline-flex items-center gap-0.5 text-ok text-[10.5px]">
        <BadgeCheck size={11} /> {t("plugins.official")}
      </span>
    );
  if (l.reviewed)
    return (
      <span className="inline-flex items-center gap-0.5 text-ok text-[10.5px]">
        <BadgeCheck size={11} /> {t("plugins.reviewed")}
      </span>
    );
  return null;
}

/** One permission in plain words, with what it is limited to. */
export function PermLine({ p, m, isNew }: { p: Permission; m: Manifest; isNew?: boolean }) {
  const { t } = useTranslation();
  const extra =
    p === "net"
      ? m.net.domains.join(", ")
      : p === "gadget"
        ? m.gadgets.map((g) => g.name).join(", ")
        : p === "map.layer"
          ? (m.map_layers ?? []).filter((l) => l.live).map((l) => l.name).join(", ")
        : p === "ui.replace"
          ? (m.replaces ?? []).map((r) => t(`nav.${r.view}`)).join(", ")
          : p === "device.port" && m.driver
            ? t(`plugins.driver.portName.${m.driver.port}`)
            : "";
  return (
    <div className="flex items-start gap-2 text-[11.5px] leading-snug" data-perm={p}>
      <i className={`mt-1 w-2 h-2 rounded-full shrink-0 ${RISK_DOT[RISK[p]]}`} />
      <span>
        <b className="font-semibold text-fg">{t(`plugins.perm.${p.replace(".", "_")}.title`)}</b> <span className="text-muted">{t(`plugins.perm.${p.replace(".", "_")}.what`, { list: extra })}</span>
        {p === "flight.command" && SIM_ONLY && <span className="ms-1 text-warn font-semibold">· {t("plugins.simOnlyBadge")}</span>}
        {isNew && <span className="ms-1 text-warn font-semibold">{t("plugins.newPerm")}</span>}
      </span>
    </div>
  );
}

export function PluginInstallDialog() {
  const { t } = useTranslation();
  const ask = useInstallAsk((s) => s.ask);
  const close = () => useInstallAsk.getState().set(null);
  const [risk, setRisk] = useState(false);
  const [fly, setFly] = useState(false);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setRisk(false);
    setFly(false);
    setFull(false);
    setBusy(false);
  }, [ask]);
  useEffect(() => {
    if (!ask) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ask]);
  if (!ask) return null;
  const { listing: l, manifest: m, update } = ask;
  const added = update ? addedPerms(l) : [];
  const community = l.section === "community";
  // The risk tick: always for community plugins; for an update only when it adds a permission.
  const needRisk = community && (!update || added.length > 0);
  const needFly = flies(m) && (!update || added.includes("flight.command"));
  // Full access asks again on every install and every update: new code runs with the user's rights.
  const needFull = fullAccess(m);
  const ok = (!needRisk || risk) && (!needFly || fly) && (!needFull || full) && !busy;
  const go = async () => {
    setBusy(true);
    if (await install(m, m.permissions)) close();
    else setBusy(false);
  };
  return (
    <div className="fixed inset-0 z-3000 bg-black/50 grid place-items-center p-4" onMouseDown={close}>
      <div role="dialog" aria-modal="true" aria-labelledby="plugin-install-title" className="panel bg-panel shadow-2xl w-full max-w-[420px] p-4 flex flex-col gap-2" onMouseDown={(e) => e.stopPropagation()} data-testid="plugin-install-dialog">
        <div className="flex items-center gap-2.5">
          <span className="w-9 h-9 rounded-lg bg-raised grid place-items-center shrink-0">
            <Plug size={17} className="text-primary" />
          </span>
          <div className="min-w-0 flex-1">
            <div id="plugin-install-title" className="text-[14px] font-semibold truncate">
              {t(update ? "plugins.install.updateTitle" : "plugins.install.title", { name: pluginName(m) })}
            </div>
            <div className="text-[11px] text-muted flex items-center gap-1.5 flex-wrap">
              <span>{m.author}</span>
              <SourceBadge l={l} />
            </div>
            <div className="text-[11px] text-muted font-mono">
              v{m.version} · {m.license}
            </div>
          </div>
          {flies(m) && !fullAccess(m) && <FliesBadge />}
        </div>
        {needFull && (
          <div className="rounded-lg border-2 border-bad bg-bad/12 px-3 py-2 text-[11.5px] leading-snug flex flex-col gap-1" data-testid="full-access-warning">
            <span className="flex items-center gap-1.5 flex-wrap">
              <FullAccessBadge />
              {flies(m) && <FliesBadge />}
            </span>
            <span>{t("plugins.install.fullText")}</span>
          </div>
        )}
        {community && (
          <div className="rounded-lg border border-warn bg-warn/10 px-3 py-2 text-[11.5px] leading-snug text-fg" data-testid="community-warning">
            <b className="text-warn">{t("plugins.install.communityTitle")}</b> {t("plugins.install.communityText")}
          </div>
        )}
        <div className="text-[10px] font-semibold uppercase tracking-wider text-dim mt-1">{t("plugins.install.able")}</div>
        <div className="flex flex-col gap-1.5">
          {sortedPerms(m).map((p) => (
            <PermLine key={p} p={p} m={m} isNew={added.includes(p)} />
          ))}
          {m.permissions.length === 0 && <div className="text-[11.5px] text-muted">{t("plugins.install.nothing")}</div>}
          {!flies(m) && !fullAccess(m) && (
            <div className="flex items-start gap-2 text-[11.5px] text-dim">
              <i className="mt-1 w-2 h-2 rounded-full shrink-0 bg-line" />
              <span>{t("plugins.install.cant")}</span>
            </div>
          )}
        </div>
        {needFly && (
          <div className="rounded-lg border border-bad/70 bg-bad/10 px-3 py-2 text-[11.5px] leading-snug" data-testid="flies-warning">
            {t("plugins.install.fliesText")}
            {SIM_ONLY && <span className="block mt-1 font-semibold text-warn">{t("plugins.simOnlyText")}</span>}
          </div>
        )}
        {needRisk && (
          <label className="flex items-start gap-2 text-[11.5px] cursor-pointer mt-0.5">
            <input type="checkbox" className="mt-0.5 accent-[var(--warn)]" checked={risk} onChange={(e) => setRisk(e.target.checked)} data-testid="risk-tick" />
            <span>{t("plugins.install.riskTick")}</span>
          </label>
        )}
        {needFull && (
          <label className="flex items-start gap-2 text-[11.5px] cursor-pointer font-semibold text-bad">
            <input type="checkbox" className="mt-0.5 accent-[var(--bad)]" checked={full} onChange={(e) => setFull(e.target.checked)} data-testid="full-tick" />
            <span>{t("plugins.install.fullTick")}</span>
          </label>
        )}
        {needFly && (
          <label className="flex items-start gap-2 text-[11.5px] cursor-pointer">
            <input type="checkbox" className="mt-0.5 accent-[var(--bad)]" checked={fly} onChange={(e) => setFly(e.target.checked)} data-testid="fly-tick" />
            <span>{t("plugins.install.flyTick")}</span>
          </label>
        )}
        <div className="flex justify-end gap-2 mt-2">
          <button className="btn h-8 px-3" onClick={close}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-primary h-8 px-3 disabled:opacity-40" disabled={!ok} onClick={() => void go()} data-testid="plugin-install-confirm">
            {busy ? t("plugins.installing") : t(update ? "plugins.update" : "plugins.install.button")}
          </button>
        </div>
        {!update && !needRisk && !needFly && !needFull && (
          <p className="text-[10.5px] text-dim flex items-center gap-1">
            <ShieldAlert size={11} /> {t("plugins.install.offAnytime")}
          </p>
        )}
      </div>
    </div>
  );
}
