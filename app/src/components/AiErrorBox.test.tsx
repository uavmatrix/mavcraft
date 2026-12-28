// "Test connection" says what to do in the user's language, not only the system's words.
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import i18n from "../i18n";
import { testConnection } from "../lib/ai/errors";
import { AiErrorBox } from "./AiErrorBox";

const failing = (code: string, detail: string) => testConnection("custom", "http://localhost:1/v1", () => Promise.reject({ code, detail }));

describe("Test connection of the AI assistant", () => {
  afterAll(() => void i18n.changeLanguage("en"));

  it("explains the error and keeps the system's words under it", async () => {
    const r = await failing("offline", "io: Connection refused (os error 111)");
    if (!("error" in r)) throw new Error("no error");
    for (const lang of ["en", "nb"]) {
      await i18n.changeLanguage(lang);
      const html = renderToStaticMarkup(<AiErrorBox error={r.error} />).replaceAll("&#x27;", "'");
      expect(html).toContain(i18n.t("ai.err.offline"));
      expect(html).toContain("os error 111");
    }
  });

  it("knows every error the app gives, and has words for the rest", async () => {
    for (const code of ["noKey", "auth", "rateLimited", "offline", "server", "notFound", "noServer", "badUrl", "badAnswer"]) {
      expect(await failing(code, "x")).toEqual({ error: { key: `ai.err.${code}`, detail: "x" } });
    }
    expect(await failing("http", "HTTP 418: teapot")).toEqual({ error: { key: "ai.err.other", detail: "HTTP 418: teapot" } });
  });

  it("gives the models when it works", async () => {
    expect(await testConnection("custom", "", async () => ["llama3.1"])).toEqual({ models: ["llama3.1"] });
  });
});
