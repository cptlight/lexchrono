import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    target: "es2021",
    sourcemap: false,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        stage: resolve(__dirname, "stage.html"),
        preview: resolve(__dirname, "preview.html"),
      },
    },
  },
  optimizeDeps: { exclude: ["pdfjs-dist"] },
});
