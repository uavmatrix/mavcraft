// Re-exports app/branding/og-image.png from og-image.html, and the README
// wordmark (wordmark-dark.png, wordmark-light.png) from wordmark.html, with the name,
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
console.log("wrote app/branding/og-image.png");

// README wordmark, for dark and light GitHub themes, at 2x.
for (const theme of ["dark", "light"]) {
  const wm = await browser.newPage({ deviceScaleFactor: 2 });
  const u = pathToFileURL(join(root, "app/branding/wordmark.html"));
  u.search = new URLSearchParams({ short: b.short_name ?? b.name, accent: b.wordmark_accent ?? "", theme }).toString();
  await wm.goto(u.href);
  await wm.evaluate(() => document.fonts.ready);
  const out = `app/branding/wordmark-${theme}.png`;
  await wm.locator("h1").screenshot({ path: join(root, out), omitBackground: true });
  console.log(`wrote ${out}`);
}
await browser.close();
