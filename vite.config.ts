import { defineConfig, loadEnv } from "vite";
import { reviewedAssets } from "./vite.public";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "path";
import { readFileSync } from "fs";
import { execSync } from "child_process";

const host = process.env.TAURI_DEV_HOST;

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

const idaBuildVersion = (process.env.IDA_BUILD_VERSION?.trim() || packageJson.version || "unknown");
const idaBuildCommit = resolveGitCommit();
const idaBuildDate = process.env.IDA_BUILD_DATE?.trim() || new Date().toISOString();

// https://vitejs.dev/config/
export default defineConfig(async ({ mode }) => {
  // Load .env / .env.local / .env.<mode> with empty prefix so PROXY_URL
  // (and other non-VITE_ vars) are picked up for the dev server proxy.
  const env = loadEnv(mode, __dirname, "");
  const apiProxyTarget =
    env.VITE_API_PROXY_TARGET
    || env.PROXY_URL
    || "http://127.0.0.1:3000";

  return ({
  publicDir: false,
  plugins: [reviewedAssets(), react(), tailwindcss()],

  define: {
    __IDA_BUILD_VERSION__: JSON.stringify(idaBuildVersion),
    __IDA_BUILD_COMMIT__: JSON.stringify(idaBuildCommit),
    __IDA_BUILD_DATE__: JSON.stringify(idaBuildDate),
  },

  optimizeDeps: {
    exclude: ["@sqlite.org/sqlite-wasm"],
  },

  // Required so Vite serves the sqlite-wasm worker + .wasm with correct MIME
  // types; do not try to bundle them through esbuild.
  assetsInclude: ["**/*.wasm"],

  worker: {
    format: "es",
  },

  // Multi-page app configuration for notification window
  build: {
    sourcemap: !!process.env.TAURI_ENV_DEBUG, // Only generate sourcemaps in debug/dev builds
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        notification: resolve(__dirname, "notification.html"),
        "meeting-indicator": resolve(__dirname, "meeting-indicator.html"),
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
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
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  });
});
