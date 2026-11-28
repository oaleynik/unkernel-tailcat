import { defineConfig } from "vite";

const securityAndIsolationHeaders = {
  // Cross-Origin Isolation enables SharedArrayBuffer for unkernel workers & SMP CPUs.
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  // Companion defensive headers.
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
};

export default defineConfig({
  optimizeDeps: {
    // Keep unkernel unbundled in dev so `new URL("./unkernel.wasm", import.meta.url)` resolves.
    exclude: ["unkernel"],
  },
  build: {
    target: "esnext",
  },
  server: {
    port: 5173,
    headers: securityAndIsolationHeaders,
    proxy: {
      // Same-origin DERP map proxy so short tailcat addresses work without upstream CORS.
      "/derpmap.json": {
        target: "https://tailcat.dev",
        changeOrigin: true,
      },
    },
  },
  preview: {
    port: 4173,
    headers: securityAndIsolationHeaders,
  },
});
