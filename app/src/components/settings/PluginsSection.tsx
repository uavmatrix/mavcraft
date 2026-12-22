// App drawer › Plugins: every installed plugin with its switch, version and
// a menu (permissions, roll back, remove), "All plugins off", the way to
// the Plugins page, and the limits for every flying plugin. Reachable in three clicks from anywhere.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MoreHorizontal, Plug, RotateCcw, Trash2 } from "lucide-react";
import { flies, fullAccess, isHelper, pluginName, refreshPlugins, remove, rollback, setAllOff, setAllowUnverified, setAllowUnverifiedNative, setEnabled, usePlugins, type InstalledPlugin } from "../../lib/plugins";
import { Row, SectionTitle } from "../ParamControls";
import { OnOff } from "../HeadingLegend";
import { FliesBadge, FullAccessBadge } from "../PluginInstall";
import { Item, MenuBox, Sep } from "../GadgetMenu";

import { openPluginPage } from "../../lib/pluginNav";
import { FlyingLimitsSection } from "./AgentSection";


function PluginRow({ p }: { p: InstalledPlugin }) {
  const { t } = useTranslation();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const busy = usePlugins((s) => !!s.busy[p.id]);
  const m = p.manifest;
  const sub = [
    `v${p.version}`,
    p.source === "sideload" ? t("plugins.unverified") : p.source === "builtin" ? t("plugins.builtIn") : null,
    p.problem ? t("plugins.broken") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="flex items-center gap-2 px-3 py-1.5 border-b border-line/60" data-plugin-row={p.id}>
      <Plug size={13} className={m && (flies(m) || fullAccess(m)) ? "text-bad shrink-0" : "text-primary shrink-0"} />
      <div className="min-w-0 flex-1">
        <div className="text-sm truncate flex items-center gap-1.5">
          <span className="truncate">{m ? pluginName(m) : p.id}</span>
          {m && fullAccess(m) ? <FullAccessBadge small /> : m && flies(m) && <FliesBadge small />}
        </div>
        <div className={`text-[10.5px] truncate ${p.source === "sideload" || p.problem ? "text-warn" : "text-dim"}`}>{sub}</div>
      </div>
      <button className="btn btn-ghost h-6 w-6 p-0 grid place-items-center" onClick={(e) => setMenu({ x: e.clientX, y: e.clientY + 8 })} aria-label={t("plugins.menu")}>
        <MoreHorizontal size={13} />
      </button>
      <span className={busy ? "opacity-50 pointer-events-none" : ""}>
        <OnOff on={p.enabled} set={(v) => void setEnabled(p.id, v)} />
      </span>
      {menu && (
        <MenuBox at={menu} label={m ? pluginName(m) : p.id} onClose={() => setMenu(null)} returnFocus={() => {}}>
          <Item icon={Plug} onClick={() => (setMenu(null), openPluginPage(p.id))}>
            {t("plugins.permissionsDetails")}
          </Item>
          {p.previous && p.source === "registry" && (
            <Item icon={RotateCcw} onClick={() => (setMenu(null), void rollback(p.id))}>{t("plugins.rollback", { v: p.previous })}</Item>
          )}
          <Sep />
          <Item icon={Trash2} danger onClick={() => (setMenu(null), void remove(p.id))}>
            {t("plugins.remove")}
          </Item>
        </MenuBox>
      )}
    </div>
  );
}

export function PluginsSection() {
  const { t } = useTranslation();
  const st = usePlugins((s) => s.state);
  useEffect(() => void refreshPlugins(), []);
  const list = st?.installed ?? [];
  const hasUnverified = list.some((p) => p.source === "sideload");
  const hasUnverifiedNative = list.some((p) => p.source === "sideload" && p.manifest && isHelper(p.manifest));
  return (
    <div data-plugins-section>
      <SectionTitle doc="plugins">{t("plugins.title")}</SectionTitle>
      {st?.safe && <p className="mx-3 mb-1.5 rounded-md border border-warn/60 bg-warn/10 px-2.5 py-1.5 text-xs">{t("plugins.safeStart")}</p>}
      <Row label={t("plugins.allOff")} help={t("plugins.allOffHelp")}>
        <OnOff on={!!st?.allOff} set={(v) => void setAllOff(v)} />
      </Row>
      {list.length === 0 && <p className="px-3 py-1.5 text-xs text-muted">{t("plugins.noneInstalled")}</p>}
      {/* Each plugin keeps its own switch; "All plugins off" wins while it is on. */}
      <div className={st?.allOff ? "opacity-50" : ""}>
        {list.map((p) => (
          <PluginRow key={p.id} p={p} />
        ))}
      </div>
      {hasUnverified && (
        <Row label={t("plugins.allowUnverified")} help={t("plugins.allowUnverifiedHelp")}>
          <OnOff on={!!st?.allowUnverified} set={(v) => void setAllowUnverified(v)} />
        </Row>
      )}
      {(hasUnverifiedNative || st?.allowUnverifiedNative) && (
        <Row label={t("plugins.allowUnverifiedNative")} help={t("plugins.allowUnverifiedNativeHelp")}>
          <span data-testid="allow-unverified-native">
            <OnOff on={!!st?.allowUnverifiedNative} set={(v) => void setAllowUnverifiedNative(v)} />
          </span>
        </Row>
      )}
      <div className="px-3 py-1.5">
        <button className="btn h-7 px-2.5 text-xs w-full" onClick={() => openPluginPage()} data-testid="open-plugins-page">
          {t("plugins.openPage")}
        </button>
      </div>
      <FlyingLimitsSection />
    </div>
  );
}
