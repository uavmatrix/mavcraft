# Mavrix logo

The mark is an M drawn as a flight route through a waypoint.

| File | Use |
| --- | --- |
| `logo.svg` | Master app icon (dark tile, orange route, white waypoint). |
| `logo-small.svg` | Same icon tuned for 16–32 px: full bleed, heavier strokes. Used for the favicon and small icon sizes. |
| `logo-mark.svg` | Mark only, transparent background, for placing next to the name or on other backgrounds. In the app use `LogoMark` from `src/components/Logo.tsx`, which follows the theme colours. |
| `png/logo-<size>.png` | PNG exports. 16, 24 and 32 come from `logo-small.svg`, the rest from `logo.svg`. |
| `og-image.png` | 1200×630 OpenGraph / social preview image. |

Colours: tile `#141414`, route `#ff6900` (UAVmatrix orange), waypoint `#fafafa`.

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

The OpenGraph image shows the product name as text. If the name in `branding.toml` changes, re-export `og-image.png`.
