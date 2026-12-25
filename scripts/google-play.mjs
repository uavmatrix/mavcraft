// Sends a release to Google Play for review, through the Google Play Developer API.
// google-play.yml runs it.
//   node scripts/google-play.mjs check
//     Logs in, reads the production track and tries a change that it then throws away.
//   node scripts/google-play.mjs release <file.aab> <versionCode> <name> [notes.md]
//     Uploads the bundle and sends it to all users of the production track. The bundle has the
//     debug symbols and R8's name map inside, so they need no upload of their own.
// GOOGLE_PLAY_SERVICE_ACCOUNT_JSON holds the service account's key file, PACKAGE the app.
//
// Everything happens in an "edit", a draft that counts only once it is committed. Google
// reviews what is committed. With managed publishing on in Play Console it then waits there
// for a click on "Publish changes".
import { createSign } from "node:crypto";
import { appendFileSync, openAsBlob, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const HOST = "https://androidpublisher.googleapis.com";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const TRACK = "production";
/** Google Play's limit for the notes of one language. */
export const NOTES_MAX = 500;

/** What says something only about another platform or store: Google wants none of that in the notes. */
const ELSEWHERE = /\b(iphones?|ipads?|ios|apple|app store|testflight|windows|macos|mac|linux|google play)\b/i;

/** The GitHub release's list of changes as Google Play's plain text, as many as fit. */
export function playNotes(markdown, max = NOTES_MAX) {
  const items = [];
  let skip = false;
  for (const line of (markdown ?? "").split(/\r?\n/)) {
    const heading = /^#+\s+(.*)/.exec(line);
    if (heading) skip = /maintenance|documentation|install/i.test(heading[1]);
    const item = /^[-*]\s+(.*)/.exec(line)?.[1];
    if (!item || skip || ELSEWHERE.test(item)) continue;
    const text = item
      .replace(/\s*\(#\d+\)\s*$/, "")
      .replace(/^[a-z]+(\([^)]*\))?!?:\s*/, "")
      .replace(/\\([^\w\s])/g, "$1")
      .replace(/\\_/g, "_")
      .replace(/[`*]/g, "")
      .trim();
    if (text) items.push(`• ${text[0].toUpperCase()}${text.slice(1)}`);
  }
  if (!items.length) return "Fixes and improvements.";
  const out = [];
  const size = (lines) => [...lines.join("\n")].length;
  const more = (n) => `• And ${n} more`;
  for (const [i, item] of items.entries()) {
    const left = items.length - i - 1;
    if (size([...out, item, ...(left ? [more(left)] : [])]) > max) break;
    out.push(item);
  }
  const left = items.length - out.length;
  if (!out.length) return "Fixes and improvements.";
  return (left ? [...out, more(left)] : out).join("\n");
}

/** The key file's contents. Never quotes them: a parse error of Node does. */
export function readKey(json) {
  let key;
  try {
    key = JSON.parse(json);
  } catch {
    // Said below.
  }
  if (key?.type !== "service_account" || !key.client_email || !key.private_key) throw new Error("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is not a service account's key. Paste the whole downloaded .json file into the secret.");
  return key;
}

const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fetch that tries again when the network or Google's side fails. */
async function patiently(url, options, tries = 4, pause = 3000) {
  for (let i = 1; ; i++) {
    const r = await fetch(url, options).catch((e) => e);
    const failed = r instanceof Error || r.status >= 500 || r.status === 429;
    if (!failed) return r;
    if (i >= tries) {
      if (r instanceof Error) throw new Error(`no answer from Google (${r.cause?.code ?? r.message})`);
      return r;
    }
    await wait(pause * i);
  }
}

async function answer(r) {
  const text = await r.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { error: { message: text.slice(0, 200) } };
  }
}

export class PlayError extends Error {
  constructor(what, status, message) {
    super(`${what}: ${message || "no reason given"} (HTTP ${status})`);
    this.status = status;
  }
}

/** Google Play for one app, logged in with the key. */
export async function login(key, pkg, { pause } = {}) {
  const clean = (s) => String(s ?? "").replaceAll(key.client_email, "the service account").replaceAll(key.project_id || "\0", "the project");
  const now = Math.floor(Date.now() / 1000);
  const aud = "https://oauth2.googleapis.com/token";
  const claim = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: key.client_email, scope: SCOPE, aud, iat: now, exp: now + 3600 })}`;
  let signature;
  try {
    signature = createSign("RSA-SHA256").update(claim).sign(key.private_key, "base64url");
  } catch {
    throw new Error("The private key in GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is damaged. Paste the whole downloaded .json file into the secret again.");
  }
  const r = await patiently(aud, { method: "POST", body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${claim}.${signature}` }) }, 4, pause);
  const token = await answer(r);
  if (!r.ok) throw new PlayError("Google refused the login", r.status, clean(token.error_description ?? token.error));

  const app = `/androidpublisher/v3/applications/${pkg}/edits`;
  const call = async (what, method, path, body, { upload = false, tries } = {}) => {
    const headers = { authorization: `Bearer ${token.access_token}` };
    if (upload) headers["content-type"] = "application/octet-stream";
    else if (body) headers["content-type"] = "application/json";
    const res = await patiently(`${HOST}${upload ? "/upload" : ""}${app}${path}`, { method, headers, body: upload || !body ? body : JSON.stringify(body) }, tries, pause);
    const data = await answer(res);
    if (!res.ok) throw new PlayError(what, res.status, clean(data.error?.message));
    return data;
  };
  return {
    call,
    /** Runs `work` in a new edit and throws the edit away, unless `work` committed it. */
    async edit(work) {
      const { id } = await call("Google Play gave no access to the app", "POST", "", {});
      let open = true;
      try {
        return await work(`/${id}`, () => (open = false));
      } finally {
        if (open) await call("The unused draft was not removed", "DELETE", `/${id}`).catch((e) => console.log(e.message));
      }
    },
  };
}

const describe = (r) => `${r.name ?? "no name"} (${(r.versionCodes ?? []).join(", ")}, ${r.status})`;

/** Proves the key works, and changes nothing. */
export async function check(play) {
  return play.edit(async (edit) => {
    const track = await play.call("The production track can't be read", "GET", `${edit}/tracks/${TRACK}`);
    const releases = track.releases ?? [];
    if (releases.length) {
      await play.call("The service account may not change the production track", "PUT", `${edit}/tracks/${TRACK}`, { track: TRACK, releases });
      await play.call("Google Play refused the trial change", "POST", `${edit}:validate`);
    }
    return releases.map(describe);
  });
}

/** Uploads the bundle and sends it for review. Safe to run again. */
export async function release(play, { file, code, name, notes }) {
  return play.edit(async (edit, committed) => {
    const track = await play.call("The production track can't be read", "GET", `${edit}/tracks/${TRACK}`);
    if (track.releases?.some((r) => r.status === "completed" && r.versionCodes?.map(String).includes(String(code)))) return "already there";
    // A run that failed after its upload may have left the bundle: Google takes each code once.
    const has = async () => (await play.call("The bundles can't be read", "GET", `${edit}/bundles`)).bundles?.some((b) => String(b.versionCode) === String(code));
    for (let i = 1; !(await has()); i++) {
      try {
        const done = await play.call("Google Play refused the bundle", "POST", `${edit}/bundles?uploadType=media`, await openAsBlob(file), { upload: true, tries: 1 });
        if (String(done.versionCode) !== String(code)) throw new Error(`Google Play read version code ${done.versionCode}, not ${code}`);
        break;
      } catch (e) {
        if (i >= 3 || (e instanceof PlayError && e.status < 500)) throw e;
        console.log(`${e.message}. Trying again.`);
      }
    }
    await play.call("Google Play refused the release", "PUT", `${edit}/tracks/${TRACK}`, {
      track: TRACK,
      releases: [{ name, versionCodes: [String(code)], status: "completed", releaseNotes: [{ language: "en-US", text: notes }] }],
    });
    try {
      await play.call("Google Play did not take the release", "POST", `${edit}:commit`);
      committed();
      return "in review";
    } catch (e) {
      // After a rejection Google wants the next version sent for review by hand.
      if (!/changesNotSentForReview/.test(e.message)) throw e;
      await play.call("Google Play did not take the release", "POST", `${edit}:commit?changesNotSentForReview=true`);
      committed();
      return "not sent";
    }
  });
}

const say = (text) => {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
};

async function main([mode, file, code, name, notesFile]) {
  const pkg = process.env.PACKAGE;
  if (!pkg || !(mode === "check" || (mode === "release" && file && /^\d+$/.test(code ?? "") && name))) throw new Error("usage: google-play.mjs check | release <file.aab> <versionCode> <name> [notes.md], with PACKAGE set");
  const play = await login(readKey(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ?? ""), pkg);
  if (mode === "check") {
    const now = await check(play);
    say(`The login to Google Play works. In production now: ${now.join("; ") || "nothing yet"}. Nothing was changed.`);
    return;
  }
  const notes = playNotes(notesFile ? readFileSync(notesFile, "utf8") : "");
  console.log(`Notes for Google Play:\n${notes}\n`);
  const result = await release(play, { file, code, name, notes });
  if (result === "already there") say(`Version ${name} (${code}) is in production already.`);
  else if (result === "in review") say(`Version ${name} (${code}) is on its way to Google's review. Once it is approved, click "Publish changes" in Play Console > Publishing overview.`);
  else {
    console.log(`::warning::Google Play has version ${name}, but it needs you to send it: Play Console > Publishing overview > Send for review`);
    say(`Version ${name} (${code}) is uploaded, but Google wants it sent by hand: Play Console > Publishing overview > Send for review.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.log(`::error::${e.message.replaceAll("\n", " ")}`);
    if (e.status === 401 || e.status === 403 || e.status === 404) console.log("Check in Play Console > Users and permissions that the service account may see the app and release it to production. New access can take a day to work.");
    process.exit(1);
  });
}
