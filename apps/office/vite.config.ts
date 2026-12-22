import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

/**
 * The office talks to the API through this server's `/api` and `/socket.io` proxies, so the
 * session cookie stays same-origin (ADR-011). Both bind to loopback only.
 */
const API = process.env["ATLAS_API_URL"] ?? "http://127.0.0.1:3000";
const proxy = {
  "/api": {
    target: API,
    changeOrigin: false,
    rewrite: (path: string) => path.replace(/^\/api/, ""),
  },
  "/socket.io": { target: API, ws: true, changeOrigin: false },
};

export default defineConfig({
  plugins: [vue()],
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 4174, strictPort: true, proxy },
  build: {
    sourcemap: true,
    // The lazily loaded 3D office chunk is three.js itself (~650 kB, ~165 kB gzipped).
    chunkSizeWarningLimit: 700,
  },
});
