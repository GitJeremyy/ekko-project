import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: { port: 5183, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  // Polices en fichiers séparés : la politique de sécurité refuse celles intégrées au CSS.
  build: { target: "esnext", assetsInlineLimit: 0, rollupOptions: { input: ["index.html", "overlay.html", "full.html"] } },
});
