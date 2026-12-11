// Writes the display name from branding.toml into tauri.conf.json and the UI.
// branding.toml is the only file that holds the product name.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Tiny TOML subset parser: [sections] and key = "string" pairs. */
export function parseToml(text) {
  const out = {};
  let section = out;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const sec = line.match(/^\[([\w.-]+)\]$/);
    if (sec) {
      section = out[sec[1]] = {};
      continue;
    }
    const kv = line.match(/^([\w-]+)\s*=\s*"(.*)"$/);
    if (kv) section[kv[1]] = kv[2].replace(/\\"/g, '"');
  }
  return out;
}

const b = parseToml(readFileSync(join(root, "branding.toml"), "utf8"));
const branding = {
  name: b.product.name,
  shortName: b.product.short_name ?? b.product.name,
  // Wordmark: the end of shortName drawn in the primary colour.
  wordmarkAccent: b.product.wordmark_accent ?? "",
  tagline: b.product.tagline ?? "",
  company: b.product.company ?? "",
  website: b.product.website ?? "",
  windowTitle: (b.window?.title ?? "{name}").replace("{name}", b.product.name),
  // Help page links. Empty values hide their row.
  links: {
    supportEmail: b.help?.support_email ?? "",
    docs: b.help?.docs ?? "",
    forum: b.help?.forum ?? "",
    issues: b.help?.issues ?? "",
    store: b.help?.store ?? "",
  },
};
writeFileSync(join(root, "app/src/branding.json"), JSON.stringify(branding, null, 2) + "\n");

const confPath = join(root, "app/src-tauri/tauri.conf.json");
const conf = JSON.parse(readFileSync(confPath, "utf8"));
conf.productName = branding.name;
conf.app.windows[0].title = branding.windowTitle;
// Update feed from the Store. Without a public key the app never checks.
conf.plugins ??= {};
conf.plugins.updater = {
  pubkey: b.updates?.pubkey ?? "",
  endpoints: b.updates?.feed ? [b.updates.feed] : [],
  windows: { installMode: "passive" },
};
writeFileSync(confPath, JSON.stringify(conf, null, 2) + "\n");
// Android app name (launcher label and task title).
const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, '\\"').replace(/'/g, "\\'");
writeFileSync(
  join(root, "app/src-tauri/gen/android/app/src/main/res/values/strings.xml"),
  `<resources>\n    <string name="app_name">"${esc(branding.name)}"</string>\n    <string name="main_activity_title">"${esc(branding.name)}"</string>\n</resources>\n`,
);
console.log(`branding: ${branding.name}`);

// Agreement shown by the Windows installers (NSIS and MSI): licence summary
// plus the alpha notice from the README. The full GPLv3 text is in LICENSE.
const year = new Date().getUTCFullYear();
const license = `${branding.name}
${branding.tagline}
Copyright (C) ${year} ${branding.company}

ALPHA SOFTWARE, USE AT YOUR OWN RISK
This is an early release, meant for trying the app out. Do not rely on it to
fly real aircraft yet. Always keep a way to take manual control, follow the
rules for flying where you are, and check every mission before you fly it.

LICENCE
${branding.name} is free software: you can redistribute it and/or modify it
under the terms of the GNU General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version.

${branding.name} is distributed in the hope that it will be useful, but
WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
details.

You should have received a copy of the GNU General Public License along with
${branding.name}. If not, see https://www.gnu.org/licenses/gpl-3.0.html.

Source code: https://github.com/uavmatrix/mavcraft
${branding.company}: ${branding.website}
`;
writeFileSync(join(root, "app/src-tauri/installer/license.txt"), license.replace(/\n/g, "\r\n"));
