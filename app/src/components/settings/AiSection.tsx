// Assistant drawer › Settings tab: on/off, provider, model, the user's own API key
// (OS keychain), server URL and what the assistant may read. The note at the
// top says what the code guarantees: it never sends anything to the flight
// controller (lib/ai/tools.ts, src-tauri/src/ai.rs).
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, KeyRound, Plug, ShieldCheck, Sparkles, X } from "lucide-react";
import { aiCore, inTauri } from "../../lib/core";
import { PROVIDERS, URL_HINTS, loadKeyState, modelOf, saveKey, shareOf, useAiKeys, useAiPrefs, useAiTab, type AiProvider, type AiShare } from "../../lib/ai/settings";
import { testConnection } from "../../lib/ai/errors";
import { useApp } from "../../lib/store";
import { AiErrorBox } from "../AiErrorBox";
import { Row, SectionTitle } from "../ParamControls";
import { ReadMore } from "../ReadMore";
import { SECTION_DOCS } from "../../lib/docs";

const SHARE: (keyof AiShare)[] = ["params", "settings", "messages", "logs", "mission", "telemetry"];

/** App drawer: where the assistant's settings went, with a button that opens them. */
export function AiLink() {
  const { t } = useTranslation();
  return (
    <div data-ai-link>
      <SectionTitle doc="assistant">{t("ai.section")}</SectionTitle>
      <p className="px-3 text-xs text-muted leading-relaxed">{t("ai.moved")}</p>
      <div className="px-3 pt-1.5 pb-2">
        <button
          className="btn h-7 px-2 text-xs"
          onClick={() => {
            useAiTab.setState({ tab: "settings" });
            useApp.getState().showDrawer("assistant");
          }}
        >
          <Sparkles size={12} />
          {t("ai.openAssistant")}
        </button>
      </div>
    </div>
  );
}

export function AiSection() {
  const { t } = useTranslation();
  const p = useAiPrefs();
  const provider = p.provider;
  const saved = useAiKeys((s) => s.saved[provider]);
  const where = useAiKeys((s) => s.where);
  const [key, setKey] = useState("");
  const [keyErr, setKeyErr] = useState<string | null>(null);
  const storeKey = async (value: string) => {
    setKeyErr(null);
    try {
      await saveKey(provider, value);
      setKey("");
    } catch (e) {
      const o = (e ?? {}) as { code?: string; detail?: string };
      setKeyErr(t(`ai.err.${o.code ?? "other"}`, { defaultValue: t("ai.err.other") }) + (o.detail ? ` (${o.detail})` : ""));
    }
  };
  const [models, setModels] = useState<string[]>([]);
  const [test, setTest] = useState<Awaited<ReturnType<typeof testConnection>> | "busy" | null>(null);
  // Counts tests and provider changes: a result that comes after either is dropped.
  const run = useRef(0);
  const share = shareOf(p);

  useEffect(() => {
    run.current++;
    void loadKeyState(provider);
    setModels([]);
    setTest(null);
    setKeyErr(null);
    // A key typed but not saved was for the other provider.
    setKey("");
  }, [provider]);

  const runTest = async () => {
    const mine = ++run.current;
    setTest("busy");
    const r = await testConnection(provider, p.baseUrls?.[provider] ?? "", aiCore.models);
    if (mine !== run.current) return;
    if ("models" in r) setModels(r.models);
    setTest(r);
  };

  return (
    <div data-ai-settings className="pt-2.5">
      <div className="mx-3 mb-2 p-2.5 rounded-lg border border-ok/45 bg-ok/8 flex gap-2 text-xs leading-relaxed" data-ai-safety>
        <ShieldCheck size={16} className="text-ok shrink-0 mt-px" />
        <span>
          <b className="font-semibold">{t("ai.safety")}</b> {t("ai.safetyMore")}
        </span>
      </div>
      <Row label={t("ai.enable")} help={t("ai.enableHelp")}>
        <div className="seg">
          {[false, true].map((on) => (
            <button key={String(on)} data-on={p.enabled === on} onClick={() => p.set({ enabled: on })}>
              {t(on ? "common.on" : "common.off")}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("ai.provider")} help={t(`ai.providerHelp.${provider}`)}>
        <div className="seg">
          {PROVIDERS.map((id) => (
            <button key={id} data-on={provider === id} onClick={() => p.set({ provider: id as AiProvider })}>
              {t(`ai.providers.${id}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("ai.model")}>
        <input
          className="input num text-xs w-[180px]"
          list="ai-models"
          spellCheck={false}
          value={p.models?.[provider] ?? ""}
          placeholder={modelOf({ provider, models: { ...p.models, [provider]: "" } }) || "llama3.1"}
          onChange={(e) => p.set({ models: { ...p.models, [provider]: e.target.value } })}
        />
        <datalist id="ai-models">
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </Row>
      <div className="px-3 py-1.5 border-b border-line/60">
        <div className="flex items-center gap-1.5 mb-1">
          <span className="text-sm">{t("ai.apiKey")}</span>
          <span className={`ms-auto text-[10.5px] px-1.5 py-0.5 rounded ${saved ? "bg-ok/15 text-ok" : "bg-raised text-dim"}`}>
            {saved ? t("ai.keySaved") : provider === "custom" ? t("ai.keyOptional") : t("ai.keyNone")}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <input
            className="input num text-xs flex-1"
            type="password"
            spellCheck={false}
            autoComplete="off"
            placeholder={saved ? "••••••••••••" : t("ai.keyPlaceholder")}
            value={key}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && key.trim() && void storeKey(key)}
            data-ai-key
          />
          <button className="btn h-7 px-2 text-xs" disabled={!key.trim() || !inTauri} onClick={() => void storeKey(key)}>
            {t("ai.keySave")}
          </button>
          {saved && (
            <button className="btn btn-ghost h-7 px-1.5 text-xs text-bad" title={t("ai.keyRemove")} aria-label={t("ai.keyRemove")} onClick={() => void storeKey("")}>
              <X size={13} />
            </button>
          )}
        </div>
        {keyErr && (
          <em className="not-italic block text-[10.5px] text-bad mt-1" data-ai-key-error>
            {keyErr}
          </em>
        )}
        <em className="not-italic text-[10.5px] text-dim flex items-center gap-1 mt-1">
          <KeyRound size={11} />
          {where === "session" ? t("ai.keySession") : t("ai.keyHelp")}
        </em>
      </div>
      {/* Own server: the Provider row above already says what kind of server; don't repeat it here. */}
      <Row label={t("ai.serverUrl")} help={provider === "custom" ? undefined : t("ai.serverUrlHelp")}>
        <input
          className="input num text-xs w-[180px]"
          spellCheck={false}
          value={p.baseUrls?.[provider] ?? ""}
          placeholder={URL_HINTS[provider]}
          onChange={(e) => p.set({ baseUrls: { ...p.baseUrls, [provider]: e.target.value } })}
        />
      </Row>
      <div className="px-3 py-1.5 flex flex-wrap items-center gap-2 border-b border-line/60">
        <button className="btn h-7 px-2 text-xs" disabled={test === "busy" || !inTauri} onClick={() => void runTest()}>
          <Plug size={12} />
          {test === "busy" ? t("ai.testing") : t("ai.test")}
        </button>
        {test && test !== "busy" && "models" in test && (
          <span className="text-[10.5px] px-1.5 py-0.5 rounded flex items-center gap-1 min-w-0 bg-ok/15 text-ok">
            <Check size={11} />
            <span className="truncate">{t("ai.testOk", { count: test.models.length })}</span>
          </span>
        )}
        {test && test !== "busy" && "error" in test && (
          <div className="w-full">
            <AiErrorBox error={test.error} />
          </div>
        )}
      </div>
      <div className="px-3 pt-2.5 pb-1 text-[10.5px] font-semibold tracking-[.08em] uppercase text-dim">{t("ai.share")}</div>
      {SHARE.map((k) => (
        <label key={k} className="flex items-start gap-2 px-3 py-1 cursor-pointer">
          <input type="checkbox" className="accent-(--primary) mt-0.5" checked={share[k]} onChange={(e) => p.set({ share: { ...share, [k]: e.target.checked } })} />
          <span className="text-sm">
            {t(`ai.shareItems.${k}`)}
            {t(`ai.shareItems.${k}Help`) && <small className="block text-[10.5px] text-dim">{t(`ai.shareItems.${k}Help`)}</small>}
          </span>
        </label>
      ))}
      <p className="px-3 pt-1 pb-2 text-[10.5px] text-dim">{t("ai.shareHelp")}</p>
      <div className="px-3 pb-2">
        <ReadMore path={SECTION_DOCS.assistant} />
      </div>
    </div>
  );
}
