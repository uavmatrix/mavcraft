// Writes the iPhone and iPad images from the logo: the app icon (default, dark
// and tinted, 1024 px; Xcode makes every other size from it) and the mark on
// the launch screen. Run from the repo root after changing
// app/branding/logo-ios.svg. Needs Playwright with Chromium.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const svg = readFileSync("app/branding/logo-ios.svg", "utf8");
const assets = "app/src-tauri/gen/apple/Assets.xcassets";
const icon = join(assets, "AppIcon.appiconset");
const launch = join(assets, "LaunchMark.imageset");
for (const d of [icon, launch]) mkdirSync(d, { recursive: true });

const noTile = "#bg { display: none }";
const images = [
  { file: join(icon, "icon-1024.png"), px: 1024 },
  // The system draws its own dark or tinted background behind these two.
  { file: join(icon, "icon-dark-1024.png"), px: 1024, css: noTile },
  { file: join(icon, "icon-tinted-1024.png"), px: 1024, css: `${noTile} #mark { filter: grayscale(1) brightness(1.7) }`, opaque: "#000" },
  ...[1, 2, 3].map((s) => ({ file: join(launch, `mark@${s}x.png`), px: 120 * s, css: noTile })),
];

const browser = await chromium.launch();
const page = await browser.newPage();
for (const { file, px, css = "", opaque } of images) {
  await page.setViewportSize({ width: px, height: px });
  await page.setContent(`<style>html,body{margin:0;background:${opaque ?? "transparent"}}svg{display:block;width:${px}px;height:${px}px}${css}</style>${svg}`);
  await page.screenshot({ path: file, omitBackground: !opaque });
  console.log(file);
}
await browser.close();

const info = { author: "xcode", version: 1 };
const look = (value) => ({ appearances: [{ appearance: "luminosity", value }] });
const one = { idiom: "universal", platform: "ios", size: "1024x1024" };
const json = (dir, images) => writeFileSync(join(dir, "Contents.json"), JSON.stringify({ images, info }, null, 2) + "\n");
json(icon, [
  { ...one, filename: "icon-1024.png" },
  { ...one, ...look("dark"), filename: "icon-dark-1024.png" },
  { ...one, ...look("tinted"), filename: "icon-tinted-1024.png" },
]);
json(launch, [1, 2, 3].map((s) => ({ idiom: "universal", scale: `${s}x`, filename: `mark@${s}x.png` })));
