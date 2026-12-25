#!/usr/bin/env node
// Which parts of ci.yml a pull request needs, from the files it changes.
//
//   node scripts/ci-needs.mjs                  in CI, on the PR's merge commit
//   node scripts/ci-needs.mjs <base> <head>    by hand, for any two commits
//
// Writes rust=, ui= and licences=true|false to $GITHUB_OUTPUT. A file counts
// for rust and ui unless a rule below says it can't matter, so a new kind of
// file runs everything. So do pushes to main and anything this script is
// unsure of.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { posix } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 });

/** Changes to these run everything: they are the checks. */
const CHECKS = /^(\.github\/workflows\/ci\.yml|scripts\/ci-[^/]+)$/;
/** Text and other workflows. The product name check reads them, and always runs. */
const TEXT = /^([^/]+\.md|docs\/.*|\.claude\/.*|\.github\/.*)$/;
/** The UI and its own tools. Rust reads a few of these files: see rustReads(). */
const UI = /^app\/(src\/.*|e2e\/.*|index\.html|package(-lock)?\.json|tsconfig\.json|vite\.config\.ts)$/;
/** The Android and iOS projects around the app. CI's Rust checks build for Linux. */
const PHONES = /^app\/src-tauri\/gen\/(android|apple)\//;
/** The Rust checks run none of these but CHECKS and LICENCES. */
const SCRIPTS = /^scripts\//;
/** Checks the licences of the Rust crates too. That alone needs no build. */
const LICENCES = "scripts/third-party-notices.mjs";
const notRust = (f) => !CHECKS.test(f) && [TEXT, UI, PHONES, SCRIPTS].some((r) => r.test(f));

/**
 * Files outside the crates that Rust code names in a string: an
 * include_str!("../../../app/src/...") or a path a test opens. `lines` are
 * `file:"string"`, found in the sources each time, so a test that starts to
 * read another file is covered. A path may count from the source file, its
 * crate or the repository, so every folder above the file is tried.
 */
function rustReads(lines) {
  const out = new Set();
  for (const line of lines) {
    const at = line.indexOf(":");
    const path = line.slice(at + 2, -1).replace(/^\/+/, "");
    for (let dir = posix.dirname(line.slice(0, at)); ; dir = posix.dirname(dir)) {
      const f = posix.join(dir, path).replace(/\/$/, "");
      if (notRust(f)) out.add(f);
      if (dir === ".") break;
    }
  }
  return out;
}

/** What the changed files need, and the first file that needs it. */
function needs(files, reads) {
  const why = { rust: null, ui: null, licences: null };
  const read = (f) => [...reads].some((r) => f === r || f.startsWith(`${r}/`));
  for (const f of files) {
    if (!TEXT.test(f) || CHECKS.test(f)) why.ui ??= f;
    if (read(f) || !notRust(f)) why.rust ??= f;
    if (f === LICENCES) why.licences = f;
  }
  why.licences ??= why.rust;
  return why;
}

/** The two commits to compare, or null to run everything. */
function range() {
  const [base, head] = process.argv.slice(2);
  if (base && head) return [base, head];
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return null;
  // GitHub checks out the PR merged into main: the first parent is main.
  const parents = git("rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ").slice(1);
  return parents.length === 2 ? [parents[0], "HEAD"] : null;
}

const r = range();
const all = "every check runs here";
let why = { rust: all, ui: all, licences: all };
if (r) {
  // --no-renames: a moved file counts at its old and its new place.
  const files = git("diff", "--name-only", "--no-renames", "-z", ...r).split("\0").filter(Boolean);
  const paths = git("grep", "-oE", '"[^" ]*(\\.\\./|app/|docs/|scripts/|\\.github/)[^" ]*"', "--", "*.rs").split("\n").filter(Boolean);
  if (files.length) why = needs(files, rustReads(paths));
}
for (const [part, file] of Object.entries(why)) {
  console.log(`${part}: ${file ? `run (${file})` : "skip, nothing it reads has changed"}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${part}=${file !== null}\n`);
}
