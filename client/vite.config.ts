import fs from "fs";
import path from "path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// Same image policy as the production server (ALLOW_REMOTE_IMAGES), so remote images in notes
// behave the same in development. The rest of the production CSP would break Vite's dev tooling.
const allowRemoteImages = /^(true|1|yes|on)$/i.test(process.env.ALLOW_REMOTE_IMAGES ?? "");
const devImageCsp = `img-src 'self' data: blob:${allowRemoteImages ? " https:" : ""}`;
// Build metadata, injected by the Docker build (APP_VERSION / GIT_SHA build args). Same rules as
// server/src/config.ts so the UI and /api/health always agree; local builds report "dev".
const rawVersion = process.env.APP_VERSION?.trim();
const appVersion = rawVersion && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(rawVersion) ? rawVersion : "dev";
const rawSha = process.env.GIT_SHA?.trim().toLowerCase();
const gitSha = rawSha && /^[0-9a-f]{7,40}$/.test(rawSha) ? rawSha : null;
const buildId = `${appVersion}-${gitSha ? gitSha.slice(0, 7) : "dev"}-${Date.now().toString(36)}`;

/** Emits dist/version.json (served no-cache) so open PWA tabs can detect new client deploys. */
function versionManifestPlugin(): Plugin {
  return {
    name: "joplin-web-version-manifest",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: `${JSON.stringify({ version: appVersion, gitSha, buildId })}\n`,
      });
    },
  };
}

// pdf.js loads its no-WASM decoders by fixed file name from one directory (lib/pdf-thumbnail.ts).
// assets/ is cached as immutable, so the directory carries the version instead of a file hash.
const pdfjsVersion = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "node_modules/pdfjs-dist/package.json"), "utf8")
).version;

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), versionManifestPlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
    __GIT_SHA__: JSON.stringify(gitSha),
    __BUILD_ID__: JSON.stringify(buildId),
  },
  build: {
    rollupOptions: {
      output: {
        assetFileNames: (asset) =>
          asset.names.some((name) => name.endsWith("_nowasm_fallback.js"))
            ? `assets/pdfjs-${pdfjsVersion}/[name][extname]`
            : "assets/[name]-[hash][extname]",
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    headers: {
      "Content-Security-Policy": devImageCsp,
    },
    proxy: {
      "/api": {
        target: process.env.API_PROXY_TARGET || "http://localhost:3001",
        changeOrigin: true,
        configure: (proxy) => {
          // changeOrigin rewrites Host; pass the original one on for the backend's Origin (CSRF) check
          proxy.on("proxyReq", (proxyReq, req) => {
            if (req.headers.host) proxyReq.setHeader("X-Forwarded-Host", req.headers.host);
          });
        },
      },
    },
  },
});
