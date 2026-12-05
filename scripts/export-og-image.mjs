// Re-exports app/branding/og-image.png from og-image.html with the name,
// tagline and company in branding.toml. Needs Playwright with Chromium
// (`npx playwright install chromium` once).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { parseToml } from "./apply-branding.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const b = parseToml(readFileSync(join(root, "branding.toml"), "utf8")).product;
const url = pathToFileURL(join(root, "app/branding/og-image.html"));
url.search = new URLSearchParams({ name: b.name, short: b.short_name ?? "", accent: b.wordmark_accent ?? "", tagline: b.tagline ?? "", company: b.company ?? "" }).toString();

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.goto(url.href);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: join(root, "app/branding/og-image.png") });
await browser.close();
console.log("wrote app/branding/og-image.png");
