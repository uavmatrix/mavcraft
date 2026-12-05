import { defineConfig, searchForWorkspaceRoot } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
