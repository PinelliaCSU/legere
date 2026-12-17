import { fileURLToPath } from "node:url";
import { defineConfig, normalizePath } from "vite";
import react from "@vitejs/plugin-react";

// The repo can contain many independent benchmark checkouts, temporary
// WebView profiles and Cargo outputs. Prune those trees before OS watches
// are created. Anchor the match to this checkout, even when it lives in .tmp.
const root = normalizePath(fileURLToPath(new URL(".", import.meta.url)));
const generated = [
  ".tmp", ".target", "target", "src-tauri/target", "src-tauri/gen",
  ".cargo-home", ".pnpm-store", ".webview2", ".appdata", "artifacts",
].map(directory => root + directory);

// Tauri 期望固定端口与明确的 host：dev server 地址由 tauri.conf.json 的 build.devUrl 引用。
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  optimizeDeps: { entries: ["index.html"] },
  server: {
    port: 5273,
    strictPort: true,
    watch: {
      ignored: (file: string) => {
        const path = normalizePath(file);
        return generated.some(dir => path === dir || path.startsWith(dir + "/"));
      },
    },
  },
  build: {
    target: "es2022",
    sourcemap: true,
  },
});
