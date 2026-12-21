// The contract between a vitrine front end and the server that embeds it.
//
// The server embeds one static file tree (packages/web/dist by default, or any
// prebuilt tree named by VITRINE_WEB_DIST — e.g. a Rune/WASM build). The tree
// must contain the two HTML entry points below: `app/index.html` is the live
// app shell served at `/`, `/app/*`, `/explore`, `/login`, `/publish` and
// `/v/:id`; `index.html` is the static demo landing page served by
// packages/web/worker.ts at vitrine.phall.io. Every other non-demo file is
// served as a static asset on the app origin by the live server; `demo/**`,
// `landing.*` and `index.html` stay static-demo-only. The front end reads and
// writes everything through /api/v1.
import { existsSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

/** The live app shell (`app/index.html`) and the static demo landing (`index.html`). */
export const REQUIRED_FRONTEND_FILES = ["index.html", "app/index.html"] as const;

export const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export const contentTypeFor = (path: string): string =>
  CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

export const isTextContentType = (type: string): boolean => {
  const essence = type.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return essence.startsWith("text/") || essence === "image/svg+xml" || essence === "application/json" || essence === "application/javascript";
};

/** Every file under dir, as sorted `/`-separated paths relative to dir. */
export function listFiles(dir: string, base = dir): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p, base));
    else out.push(relative(base, p).split("\\").join("/"));
  }
  return out.sort();
}

/** Returns human-readable problems with a front-end tree; empty = valid. */
export function validateFrontendDir(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [`front end directory not found: ${dir}`];
  const errors: string[] = [];
  for (const required of REQUIRED_FRONTEND_FILES) {
    const file = join(dir, required);
    if (!existsSync(file) || !statSync(file).isFile()) errors.push(`missing required front-end file: ${required}`);
    else if (statSync(file).size === 0) errors.push(`empty required front-end file: ${required}`);
  }
  return errors;
}
