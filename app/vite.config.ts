import { defineConfig, searchForWorkspaceRoot, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cpSync, createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { createRequire } from "node:module";

// The 3D view (CesiumJS) loads its web workers, wasm decoders and a few
// textures at run time from /cesium/. Serve them from the package in dev and
// copy them into dist on build. Stars, the moon and the ICRF tables are left
// out: the 3D view has no space view.
const CESIUM_DIRS = ["Workers", "ThirdParty", "Assets/approximateTerrainHeights.json", "Assets/Images", "Assets/Textures/maki", "Assets/Textures/waterNormalsSmall.jpg"];
const TYPES: Record<string, string> = { ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml" };

function cesiumAssets(): Plugin {
  const root = join(dirname(createRequire(import.meta.url).resolve("@cesium/engine/package.json")), "Build");
  let outDir = "dist";
  return {
    name: "cesium-assets",
    configResolved(c) {
      outDir = c.build.outDir;
    },
    configureServer(server) {
      server.middlewares.use("/cesium", (req, res, next) => {
        const rel = normalize(decodeURIComponent((req.url ?? "/").split("?")[0])).replace(/^([/\\])+/, "");
        const file = join(root, rel);
        if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) return next();
        res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
        createReadStream(file).pipe(res);
      });
    },
    closeBundle() {
      for (const d of CESIUM_DIRS) cpSync(join(root, d), join(outDir, "cesium", d), { recursive: true });
    },
  };
}

// index.html's "web view too old" message runs before the app bundle, so it
// gets each locale's webviewTooOld strings written into it here.
function webviewStrings(): Plugin {
  return {
    name: "webview-strings",
    transformIndexHtml(html) {
      const dir = join(import.meta.dirname, "src/locales");
      const strings: Record<string, unknown> = {};
      for (const file of readdirSync(dir)) {
        if (extname(file) !== ".json") continue;
        const t = JSON.parse(readFileSync(join(dir, file), "utf8")).webviewTooOld;
        if (t) strings[file.slice(0, -".json".length)] = t;
      }
      if (!strings.en) throw new Error("src/locales/en.json has no webviewTooOld strings");
      // Escaped so no string can end the inline <script>.
      const json = JSON.stringify(strings).replace(/</g, "\\u003c");
      return html.replace("{ /* webview-strings */ }", json);
    },
  };
}

// Tests only: i18n.ts loads some 3000 locale files, and every test file that
// uses it loaded each one as a module of its own, 3 to 4 seconds a time. Here
// the same files are read and parsed directly instead.
function localesFromDisk(): Plugin {
  const glob = 'import.meta.glob<{ default: Record<string, unknown> }>("./locales/*/*.json", { eager: true })';
  return {
    name: "locales-from-disk",
    enforce: "pre",
    apply: () => !!process.env.VITEST,
    transform(code, id) {
      // Not i18n.ts?raw, which tests that read the source text import.
      if (id !== join(import.meta.dirname, "src/i18n.ts").replaceAll("\\", "/")) return;
      if (!code.includes(glob)) throw new Error("vite.config.ts: localesFromDisk() no longer matches src/i18n.ts");
      const dir = JSON.stringify(join(import.meta.dirname, "src/locales"));
      return `import { readdirSync as lsLocales, readFileSync as readLocale } from "node:fs";\n${code.replace(
        glob,
        `Object.fromEntries(lsLocales(${dir}, { recursive: true }).map((f) => String(f).replaceAll("\\\\", "/")).filter((f) => /^[^/]+\\/[^/]+\\.json$/.test(f)).map((f) => ["./locales/" + f, { default: JSON.parse(readLocale(${dir} + "/" + f, "utf8")) }]))`,
      )}`;
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), cesiumAssets(), webviewStrings(), localesFromDisk()],
  // The build for Google Play (google-play.yml), read in src/lib/help.ts.
  define: { "import.meta.env.GOOGLE_PLAY": JSON.stringify(process.env.MAVCRAFT_GOOGLE_PLAY === "true") },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
    // The ArduPilot parameter rename table is shared with mavcraft-core.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), "../crates/mavcraft-core/src/ardupilot_renames.json"] },
  },
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
  test: { environment: "node" },
} as never);
