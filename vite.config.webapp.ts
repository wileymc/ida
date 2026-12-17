import { defineConfig, loadEnv } from "vite";
import { reviewedAssets } from "./vite.public";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "path";
import { readFileSync } from "fs";
import { execSync } from "child_process";

// Webapp build configuration — standalone browser bundle without Tauri dependencies.
// All @tauri-apps/* and tauri-plugin-* imports are dynamically imported behind
// isDesktop() guards in src/lib/platform.ts, so they are tree-shaken away.
// We mark them as external to prevent Vite from trying to resolve native modules.

const tauriExternals = [
  "@tauri-apps/api/core",
  "@tauri-apps/api/event",
  "@tauri-apps/api/window",
  "@tauri-apps/api/webview",
  "@tauri-apps/api/webviewWindow",
  "@tauri-apps/plugin-clipboard-manager",
  "@tauri-apps/plugin-deep-link",
  "@tauri-apps/plugin-dialog",
  "@tauri-apps/plugin-notification",
  "@tauri-apps/plugin-opener",
  "@tauri-apps/plugin-process",
  "tauri-plugin-macos-permissions-api",
];

const packageJson = JSON.parse(
  readFileSync(resolve(__dirname, "package.json"), "utf8"),
) as { version?: string };

function resolveGitCommit(): string {
  const fromEnv = process.env.IDA_GIT_COMMIT?.trim();
  if (fromEnv) return fromEnv;

  try {
    return execSync("git rev-parse --short HEAD", {
      cwd: __dirname,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return "unknown";
  }
}

const idaBuildVersion = process.env.IDA_BUILD_VERSION?.trim() || packageJson.version || "unknown";
const idaBuildCommit = resolveGitCommit();
const idaBuildDate = process.env.IDA_BUILD_DATE?.trim() || new Date().toISOString();

export default defineConfig(({ mode }) => {
  // Load .env / .env.local / .env.<mode> with empty prefix so PROXY_URL
  // (and other non-VITE_ vars) are picked up for the dev server proxy.
  const env = loadEnv(mode, __dirname, "");
  const isDevelopment = mode === "development";
  const apiProxyTarget =
    env.VITE_API_PROXY_TARGET
    || (isDevelopment ? undefined : env.PROXY_URL)
    || "http://127.0.0.1:3000";

  if (isDevelopment && env.PROXY_URL && !env.VITE_API_PROXY_TARGET) {
    console.warn(
      `[vite:webapp] Ignoring PROXY_URL=${env.PROXY_URL} in development; using ${apiProxyTarget}. Set VITE_API_PROXY_TARGET to override explicitly.`,
    );
  }

  return ({
  publicDir: false,
  plugins: [reviewedAssets(), react(), tailwindcss()],

  define: {
    __IDA_BUILD_VERSION__: JSON.stringify(idaBuildVersion),
    __IDA_BUILD_COMMIT__: JSON.stringify(idaBuildCommit),
    __IDA_BUILD_DATE__: JSON.stringify(idaBuildDate),
  },

  base: "/",

  optimizeDeps: {
    exclude: ["@sqlite.org/sqlite-wasm"],
  },

  assetsInclude: ["**/*.wasm"],

  worker: {
    format: "es",
  },

  server: {
    port: 5173,
    strictPort: true,
    // COOP/COEP enable cross-origin isolation so the browser exposes
    // SharedArrayBuffer + Atomics, which the standard OPFS VFS used by
    // @sqlite.org/sqlite-wasm requires for persistent storage.
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
    proxy: {
      "/api": {
        target: apiProxyTarget,
        changeOrigin: true,
        ws: true,
        cookieDomainRewrite: "localhost",
      },
    },
  },

  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  },

  build: {
    outDir: "dist/webapp",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
      },
      external: tauriExternals,
    },
  },
  });
});
