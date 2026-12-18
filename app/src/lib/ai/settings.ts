// AI assistant settings (Assistant drawer › Settings tab). Off by default. The
// user brings their own provider and key; the key lives in the OS keychain
// (src-tauri/src/ai.rs) and only "is a key saved" comes back to the UI.
import { create } from "zustand";
import { aiCore, inTauri } from "../core";
import { definePrefs } from "../prefs";

export type AiProvider = "anthropic" | "openai" | "custom";
export const PROVIDERS: AiProvider[] = ["anthropic", "openai", "custom"];

/** Starting model per provider; the user can type or pick any other. */
export const DEFAULT_MODELS: Record<AiProvider, string> = {
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-5.5",
  custom: "",
};

/** Base URL shown as a hint; empty means the provider's own (custom needs one). */
export const URL_HINTS: Record<AiProvider, string> = {
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  custom: "http://localhost:11434/v1",
};

/** What the assistant may read. Nothing is sent while the assistant is off. */
export interface AiShare {
  /** Vehicle type, firmware, parameters and their docs, serial ports. */
  params: boolean;
  /** MavCraft's own settings and where they live. */
  settings: boolean;
  /** Vehicle messages and PreArm reasons. */
  messages: boolean;
  /** Live telemetry including the vehicle's position. */
  telemetry: boolean;
  /** The mission being edited, home and the map area: needed to draft missions. */
  mission: boolean;
  /** Flight logs on this computer (events, errors and readings, never positions) and MavCraft's own app log. */
  logs: boolean;
}

export const useAiPrefs = definePrefs("ai", {
  enabled: false,
  provider: "anthropic" as AiProvider,
  models: { ...DEFAULT_MODELS } as Record<AiProvider, string>,
  baseUrls: { anthropic: "", openai: "", custom: URL_HINTS.custom } as Record<AiProvider, string>,
  share: { params: true, settings: true, messages: true, telemetry: false, mission: true, logs: true } as AiShare,
});

export function modelOf(p: { provider: AiProvider; models: Record<AiProvider, string> }): string {
  return (p.models?.[p.provider] ?? "").trim() || DEFAULT_MODELS[p.provider];
}

export function shareOf(p: { share?: Partial<AiShare> }): AiShare {
  return { ...useAiPrefs.defaults.share, ...(p.share ?? {}) };
}

/** Which providers have a saved key (asked once, refreshed after a save). */
export const useAiKeys = create<{ saved: Partial<Record<AiProvider, boolean>>; where: "keychain" | "session" | null }>(() => ({ saved: {}, where: null }));

export async function loadKeyState(provider: AiProvider): Promise<void> {
  if (!inTauri) return;
  const saved = await aiCore.keySaved(provider).catch(() => false);
  useAiKeys.setState((s) => ({ saved: { ...s.saved, [provider]: saved } }));
}

/** Save the key (empty deletes it). */
export async function saveKey(provider: AiProvider, value: string): Promise<"keychain" | "session"> {
  const where = await aiCore.keySet(provider, value);
  useAiKeys.setState((s) => ({ saved: { ...s.saved, [provider]: value.trim() !== "" }, where }));
  // Saving a key is the user choosing to use it: turn the assistant on, so
  // its tab shows in the right rail. Removing a key leaves the switch alone.
  if (value.trim() && !useAiPrefs.getState().enabled) useAiPrefs.getState().set({ enabled: true });
  // And show Chat once it is ready (the drawer otherwise keeps Settings open).
  if (value.trim() && ready(useAiPrefs.getState(), useAiKeys.getState().saved)) useAiTab.setState({ tab: null });
  return where;
}

/** A provider is ready when it has a model and (except a custom server) a key. */
export function ready(p: { enabled: boolean; provider: AiProvider; models: Record<AiProvider, string> }, saved: Partial<Record<AiProvider, boolean>>): boolean {
  return p.enabled && !!modelOf(p) && (p.provider === "custom" || !!saved[p.provider]);
}

/**
 * Which tab the Assistant drawer shows. null = automatic: Settings until a
 * provider is ready, then Chat. Set to "settings" to open the drawer there
 * (Ctrl+K, the App drawer link).
 */
export const useAiTab = create<{ tab: "chat" | "settings" | null }>(() => ({ tab: null }));
