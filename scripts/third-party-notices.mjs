#!/usr/bin/env node
// Third-party licences: check that every dependency's licence is compatible
// with GPL-3.0-or-later, and write THIRD_PARTY_NOTICES.txt for the installer.
//
//   node scripts/third-party-notices.mjs --check [--rust] [--npm]
//   node scripts/third-party-notices.mjs --out app/src-tauri/THIRD_PARTY_NOTICES.txt
//
// Rust crates come from `cargo metadata` (all platforms, so Windows-only
// crates count too); npm packages are the app's production dependencies in
// app/node_modules. Licence texts are read from each package's own files and
// printed once per distinct text, with the packages that use it.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const check = args.includes("--check");
const outIdx = args.indexOf("--out");
const out = outIdx >= 0 ? args[outIdx + 1] : null;
const onlyRust = args.includes("--rust") && !args.includes("--npm");
const onlyNpm = args.includes("--npm") && !args.includes("--rust");

/** SPDX ids that may be combined with GPL-3.0-or-later. */
export const ALLOWED = new Set([
  "MIT",
  "MIT-0",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "ISC",
  "Zlib",
  "Unicode-3.0",
  "Unicode-DFS-2016",
  "MPL-2.0",
  "CC0-1.0",
  "Unlicense",
  "BSL-1.0",
  "CDLA-Permissive-2.0",
  "BlueOak-1.0.0",
  "Python-2.0",
  "LGPL-2.1-or-later",
  "LGPL-3.0-or-later",
  "LGPL-3.0-only",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
]);

/**
 * Whether an SPDX expression can be used under GPLv3: some OR branch whose
 * AND terms are all allowed. Accepts the old "MIT/Apache-2.0" form.
 */
export function compatible(expr) {
  if (!expr) return false;
  const tokens = expr
    .replace(/\s*\/\s*/g, " OR ")
    .replace(/\(/g, " ( ")
    .replace(/\)/g, " ) ")
    .split(/\s+/)
    .filter(Boolean);
  let i = 0;
  // or := and ("OR" and)* ; and := atom ("AND" atom)* ; atom := "(" or ")" | id ["WITH" id]
  const atom = () => {
    if (tokens[i] === "(") {
      i++;
      const v = or();
      i++; // ")"
      return v;
    }
    let id = tokens[i++];
    if (tokens[i] === "WITH") {
      id += ` WITH ${tokens[i + 1]}`;
      i += 2;
      // An exception only adds permissions.
      return ALLOWED.has(id) || ALLOWED.has(id.split(" WITH ")[0]);
    }
    return ALLOWED.has(id);
  };
  const and = () => {
    let v = atom();
    while (tokens[i] === "AND") {
      i++;
      v = atom() && v;
    }
    return v;
  };
  const or = () => {
    let v = and();
    while (tokens[i] === "OR") {
      i++;
      v = and() || v;
    }
    return v;
  };
  return or();
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)([-._].*)?$/i;

function licenceTexts(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f))
    .sort()
    .map((f) => {
      try {
        return readFileSync(join(dir, f), "utf8").replace(/\r\n/g, "\n").trim();
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function rustPackages() {
  const meta = JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], { cwd: root, maxBuffer: 256 << 20 }).toString(),
  );
  const own = new Set(meta.workspace_members);
  return meta.packages
    .filter((p) => !own.has(p.id))
    .map((p) => ({
      kind: "crate",
      name: p.name,
      version: p.version,
      license: p.license,
      url: p.repository || p.homepage || `https://crates.io/crates/${p.name}`,
      texts: licenceTexts(dirname(p.manifest_path)),
    }));
}

function npmPackages() {
  const app = join(root, "app");
  const tree = JSON.parse(
    execFileSync("npm", ["ls", "--omit=dev", "--all", "--json"], { cwd: app, maxBuffer: 64 << 20, shell: process.platform === "win32" }).toString(),
  );
  const seen = new Map();
  const walk = (deps) => {
    for (const [name, d] of Object.entries(deps ?? {})) {
      const key = `${name}@${d.version}`;
      if (seen.has(key) || !d.version) continue;
      const dir = join(app, "node_modules", name);
      let pkg = {};
      try {
        pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      } catch {
        /* nested copy: licence from the tree is enough */
      }
      const license = typeof pkg.license === "string" ? pkg.license : pkg.license?.type;
      seen.set(key, {
        kind: "npm",
        name,
        version: d.version,
        license,
        url: typeof pkg.repository === "string" ? pkg.repository : (pkg.repository?.url ?? `https://www.npmjs.com/package/${name}`),
        texts: licenceTexts(dir),
      });
      walk(d.dependencies);
    }
  };
  walk(tree.dependencies);
  return [...seen.values()];
}

const pkgs = [...(onlyNpm ? [] : rustPackages()), ...(onlyRust ? [] : npmPackages())];
pkgs.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const bad = pkgs.filter((p) => !compatible(p.license));
if (bad.length) {
  console.error("Licences not known to be compatible with GPL-3.0-or-later:");
  for (const p of bad) console.error(`  ${p.kind} ${p.name} ${p.version}: ${p.license ?? "(none declared)"}`);
  console.error("Check the licence, then add its SPDX id to ALLOWED in scripts/third-party-notices.mjs if it is compatible.");
  process.exit(1);
}
console.log(`licences: ${pkgs.length} third-party packages, all compatible with GPL-3.0-or-later`);

if (out) {
  const byText = new Map();
  const missing = [];
  for (const p of pkgs) {
    if (p.texts.length === 0) missing.push(p);
    for (const text of p.texts) {
      const h = createHash("sha256").update(text).digest("hex");
      if (!byText.has(h)) byText.set(h, { text, users: [] });
      byText.get(h).users.push(p);
    }
  }
  const line = "=".repeat(78);
  const parts = [
    "THIRD-PARTY SOFTWARE NOTICES",
    "",
    "This program is free software under the GNU General Public License,",
    "version 3 or later (see LICENSE). It includes the third-party software",
    "listed below, each under its own licence.",
    "",
    line,
    "PACKAGES",
    line,
    ...pkgs.map((p) => `${p.kind === "crate" ? "[crate]" : "[npm]  "} ${p.name} ${p.version}  (${p.license})  ${p.url}`),
  ];
  for (const { text, users } of byText.values()) {
    parts.push("", line, `Used by: ${users.map((u) => `${u.name} ${u.version}`).join(", ")}`, line, "", text);
  }
  // Media that ships with the app, beside the code packages.
  parts.push("", line, "MEDIA", line);
  for (const f of ["app/public/demo/ATTRIBUTION.txt", "app/src/assets/flags/LICENSE.txt"]) parts.push("", readFileSync(resolve(root, f), "utf8").trimEnd());
  if (missing.length) {
    parts.push("", line, "Packages without a licence file (licence as declared above):", line);
    parts.push(...missing.map((p) => `${p.name} ${p.version} (${p.license})`));
  }
  writeFileSync(resolve(root, out), parts.join("\n") + "\n");
  console.log(`wrote ${out}`);
}
if (!check && !out) console.log("Nothing written. Use --out <file> to write the notices.");
