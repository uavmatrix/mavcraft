# MavCraft GCS logo

The mark is an aircraft leaving a loiter orbit. The tapered ring follows the UAVmatrix rotor swoosh.

| File | Use |
| --- | --- |
| `logo.svg` | Master app icon (dark tile, orange orbit and faceted aircraft). |
| `logo-small.svg` | Same icon tuned for 16–32 px: full bleed, heavier ring, bigger aircraft. Used for the favicon and small icon sizes. |
| `logo-mark.svg` | Mark only, transparent background, for placing next to the name or on other backgrounds. In the app use `LogoMark` from `src/components/Logo.tsx`, which follows the theme colours. |
| `png/logo-<size>.png` | PNG exports. 16, 24 and 32 come from `logo-small.svg`, the rest from `logo.svg`. |
| `og-image.png` | 1200×630 OpenGraph / social preview image. |
| `wordmark-dark.png`, `wordmark-light.png` | README header wordmark (short name, accent in orange) for dark and light themes. Source `wordmark.html`. |

Colours: tile `#141414` to `#1f1f1f`, light facet `#ff7a1a`, dark facet `#d94a00` (UAVmatrix orange).

The favicon set lives in `app/public/` (`favicon.svg`, `favicon.ico`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`).

## Regenerating the Tauri icons

`app/app-icon.png` is the 1024 px export of `logo.svg`. From `app/`:

```sh
npx tauri icon app-icon.png
rm -rf src-tauri/icons/android src-tauri/icons/ios
cp branding/png/logo-32.png src-tauri/icons/32x32.png
convert branding/png/logo-{16,24,32,48,64,256}.png src-tauri/icons/icon.ico
```

The last two steps swap in the small-size variant so the taskbar and tray icons stay crisp.

The OpenGraph image shows the product name as text. Its source is `og-image.html`. If the name, tagline or company in `branding.toml` changes, re-export it, and the README wordmark, from the repo root with `node scripts/export-og-image.mjs` (needs Playwright with Chromium).

## iPhone and iPad

`logo-ios.svg` is the same icon without rounded corners (iOS cuts them) and with room around the mark. `NODE_PATH=$(npm root -g) node scripts/export-ios-images.mjs` (needs Playwright with Chromium) writes the default, dark and tinted app icons and the launch screen's mark into `src-tauri/gen/apple/Assets.xcassets`.

## Windows installer

The NSIS installer and uninstaller use `src-tauri/icons/icon.ico`. Its side panel (`src-tauri/installer/nsis-sidebar.bmp`, 164×314) and page header (`nsis-header.bmp`, 150×57) are made from `png/logo-256.png`; regenerate them if the logo changes. The agreement page shows `src-tauri/installer/license.txt`, which `scripts/apply-branding.mjs` writes from `branding.toml`.
