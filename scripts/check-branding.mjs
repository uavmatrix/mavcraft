// Fails if the product's display name appears outside branding.toml and the
// files generated from it, so renaming the product stays a one-file change.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseToml } from "./apply-branding.mjs";

const name = parseToml(readFileSync("branding.toml", "utf8")).product.name;
// Allowed: the branding source, generated files, docs, and package/crate/repo
// identifiers (lowercase `mavcraft`).
const allowed = [/^branding\.toml$/, /^app\/src\/branding\.json$/, /^app\/src-tauri\/tauri\.conf\.json$/, /^app\/src-tauri\/installer\/license\.txt$/, /^app\/src-tauri\/gen\/android\/app\/src\/main\/res\/values\/strings\.xml$/, /\.md$/, /^LICENSE$/];
const files = execSync("git ls-files", { encoding: "utf8" }).split("\n").filter(Boolean);
const bad = [];
for (const f of files) {
  if (allowed.some((r) => r.test(f)) || /\.(png|ico|icns|bmp|lock)$/.test(f)) continue;
  const text = readFileSync(f, "utf8");
  if (text.includes(name)) bad.push(f);
}
if (bad.length) {
  console.error(`"${name}" appears outside branding.toml in:\n  ${bad.join("\n  ")}`);
  process.exit(1);
}
console.log(`ok: "${name}" only in branding files`);
