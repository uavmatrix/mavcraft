// What went wrong with the AI provider, in the user's language, with the
// provider's or system's own words as the detail. Used by the chat and by
// "Test connection" in the settings.
import type { AiProvider } from "./settings";

export interface AiError {
  /** i18n key of what happened and what to do. */
  key: string;
  /** The provider's or system's own words (not translated). */
  detail?: string;
}

const KNOWN = ["noKey", "auth", "rateLimited", "offline", "server", "notFound", "noServer", "badUrl", "badAnswer"];

export function errorOf(e: unknown): AiError {
  const o = (e ?? {}) as { code?: string; detail?: string; message?: string };
  return { key: `ai.err.${KNOWN.includes(o.code ?? "") ? o.code : "other"}`, detail: o.detail ?? o.message ?? (typeof e === "string" ? e : undefined) };
}

/** Ask the provider for its models: shows that the server and key work. */
export async function testConnection(provider: AiProvider, baseUrl: string, models: (provider: AiProvider, baseUrl: string) => Promise<string[]>): Promise<{ models: string[] } | { error: AiError }> {
  try {
    return { models: await models(provider, baseUrl) };
  } catch (e) {
    return { error: errorOf(e) };
  }
}
