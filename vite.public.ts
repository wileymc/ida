import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

// User exports can land alongside app icons. Never copy this directory wholesale.
const assets = new Map([
  ["apple-touch-icon.png", "image/png"],
  ["favicon.svg", "image/svg+xml"],
  ["ida-full-no-bg-white.png", "image/png"],
  ["ida-full-no-bg.png", "image/png"],
  ["ida-plus-no-bg.png", "image/png"],
  ["ida.svg", "image/svg+xml"],
  ["manifest.webmanifest", "application/manifest+json"],
  ["pwa-icon-192.png", "image/png"],
  ["pwa-icon-512.png", "image/png"],
  ["pwa-icon-maskable-512.png", "image/png"],
  ["seo-card.png", "image/png"],
  ["sw.js", "text/javascript"],
]);

export function reviewedAssets(): Plugin {
  let directory: string;
  function read(name: string) {
    const file = join(directory, name);
    if (!lstatSync(directory).isDirectory() || !lstatSync(file).isFile()) {
      throw new Error("Expected regular static files in public");
    }
    return readFileSync(file);
  }
  return {
    name: "reviewed-public-assets",
    configResolved(config) {
      directory = join(config.root, "public");
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = req.url?.split("?")[0].slice(1) ?? "";
        const mime = assets.get(name);
        if (!mime) return next();
        res.setHeader("Content-Type", mime);
        res.end(read(name));
      });
    },
    generateBundle() {
      for (const fileName of assets.keys()) {
        this.emitFile({ type: "asset", fileName, source: read(fileName) });
      }
    },
  };
}
