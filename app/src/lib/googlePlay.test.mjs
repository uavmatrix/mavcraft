// scripts/google-play.mjs against a small stand-in for Google.
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { check, login, NOTES_MAX, playNotes, readKey, release } from "../../../scripts/google-play.mjs";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const KEY = { type: "service_account", client_email: "robot@test-project.example", project_id: "test-project", private_key: privateKey };
const file = join(mkdtempSync(join(tmpdir(), "play-")), "app.aab");
writeFileSync(file, "the bundle");
const NEW = { file, code: "23799999", name: "0.2.37", notes: "• New" };

/** `answers`: what one call ("METHOD path") gives instead, once each. */
function google(answers = {}) {
  const g = { calls: [], live: [{ name: "0.2.36", versionCodes: ["23700014"], status: "completed" }], bundles: [{ versionCode: 23700014 }], draft: null };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal("fetch", async (url, { method, headers, body }) => {
    const u = new URL(url);
    if (u.host === "oauth2.googleapis.com") {
      const [head, claim, sig] = body.get("assertion").split(".");
      expect(createVerify("RSA-SHA256").update(`${head}.${claim}`).verify(publicKey, sig, "base64url")).toBe(true);
      return answers.token?.() ?? json({ access_token: "t0ken" });
    }
    expect(headers.authorization).toBe("Bearer t0ken");
    const call = `${method} ${u.pathname.replace("/androidpublisher/v3/applications/app.id/edits", "")}${u.search}`;
    g.calls.push(call);
    const other = answers[call]?.shift();
    if (other) return other();
    if (call === "POST ") return (g.draft = { releases: g.live }), json({ id: "7" });
    if (call === "DELETE /7") return (g.draft = null), new Response(null, { status: 204 });
    if (call === "GET /7/tracks/production") return json({ track: "production", releases: g.draft.releases });
    if (call === "PUT /7/tracks/production") return (g.draft.releases = JSON.parse(body).releases), json({});
    if (call === "GET /7/bundles") return json({ bundles: g.bundles });
    if (call === "POST /upload/7/bundles?uploadType=media") {
      expect(await body.text()).toBe("the bundle");
      return g.bundles.push({ versionCode: 23799999 }), json({ versionCode: 23799999 });
    }
    if (call === "POST /7:validate") return json({ id: "7" });
    if (call.startsWith("POST /7:commit")) return (g.live = g.draft.releases), json({ id: "7" });
    return json({ error: { message: `unknown call ${call}` } }, 404);
  });
  return g;
}
const enter = () => login(KEY, "app.id", { pause: 0 });
const fail = (status, message) => () => new Response(JSON.stringify({ error: { message } }), { status });
afterEach(() => vi.unstubAllGlobals());

describe("sending a release", () => {
  it("uploads the bundle and sends it to all users with its notes", async () => {
    const g = google();
    expect(await release(await enter(), NEW)).toBe("in review");
    expect(g.live).toEqual([{ name: "0.2.37", versionCodes: ["23799999"], status: "completed", releaseNotes: [{ language: "en-US", text: "• New" }] }]);
    expect(g.calls.at(-1)).toBe("POST /7:commit");
  });
  it("does nothing the second time", async () => {
    const g = google();
    await release(await enter(), NEW);
    expect(await release(await enter(), NEW)).toBe("already there");
    expect(g.calls.filter((c) => c.includes("upload"))).toHaveLength(1);
    expect(g.draft).toBeNull();
  });
  it("doesn't upload a bundle again that arrived although the answer got lost", async () => {
    const g = google({ "POST /upload/7/bundles?uploadType=media": [() => (g.bundles.push({ versionCode: 23799999 }), fail(503, "later")())] });
    expect(await release(await enter(), NEW)).toBe("in review");
    expect(g.calls.filter((c) => c.includes("upload"))).toHaveLength(1);
  });
  it("leaves the sending to the maintainer when Google wants that after a rejection", async () => {
    const g = google({ "POST /7:commit": [fail(400, "Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true.")] });
    expect(await release(await enter(), NEW)).toBe("not sent");
    expect(g.live[0].name).toBe("0.2.37");
  });
  it("removes the draft and changes nothing when Google refuses", async () => {
    const g = google({ "PUT /7/tracks/production": [fail(403, "The caller robot@test-project.example does not have permission")] });
    await expect(release(await enter(), NEW)).rejects.toThrow("Google Play refused the release: The caller the service account does not have permission (HTTP 403)");
    expect(g.live[0].name).toBe("0.2.36");
    expect(g.calls.at(-1)).toBe("DELETE /7");
  });
});

describe("checking the login", () => {
  it("tries a change and throws it away", async () => {
    const g = google();
    expect(await check(await enter())).toEqual(["0.2.36 (23700014, completed)"]);
    expect(g.calls).toContain("PUT /7/tracks/production");
    expect(g.calls.at(-1)).toBe("DELETE /7");
    expect(g.calls.some((c) => c.includes("commit") || c.includes("upload"))).toBe(false);
  });
  it("says why Google refused the login", async () => {
    google({ token: () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid JWT Signature." }), { status: 400 }) });
    await expect(enter()).rejects.toThrow("Google refused the login: Invalid JWT Signature. (HTTP 400)");
  });
  it("never quotes the key", async () => {
    for (const bad of ["", "s3cret", '{"private_key": "s3cret', '{"type":"service_account","private_key":"s3cret"}']) expect(() => readKey(bad)).toThrow(/^GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is not a service account's key\. Paste the whole downloaded \.json file into the secret\.$/);
    await expect(login({ ...KEY, private_key: "s3cret" }, "app.id")).rejects.toThrow(/^The private key in GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is damaged\./);
  });
});

describe("notes for Google Play", () => {
  it("lists what is new, without prefixes, numbers and other platforms", () => {
    const body = "## What's changed\r\n\r\n## 🚀 Features\r\n\r\n- feat(plan): draw a \\<b\\> on `SYSID\\_MYGCS` (#12)\r\n- feat: MavCraft for iPhone and iPad (#13)\r\n\r\n## 🐛 Fixes\r\n\r\n- fix: keep the map (#14)\r\n\r\n## 🧰 Maintenance\r\n\r\n- ci: faster (#15)\r\n\r\n### Install\r\n\r\nWindows: `.exe`\r\n";
    expect(playNotes(body)).toBe("• Draw a <b> on SYSID_MYGCS\n• Keep the map");
  });
  it("stays within the limit and counts the rest", () => {
    const notes = playNotes(Array.from({ length: 90 }, (_, i) => `- fix: change number ${i} of a long release (#${i})`).join("\n"));
    expect([...notes].length).toBeLessThanOrEqual(NOTES_MAX);
    const shown = notes.split("\n").length - 1;
    expect(notes.endsWith(`• And ${90 - shown} more`)).toBe(true);
  });
  it("has words for a release without a list", () => {
    for (const body of [null, "", "Hello", "- feat: a new iPad layout (#1)"]) expect(playNotes(body)).toBe("Fixes and improvements.");
  });
});
