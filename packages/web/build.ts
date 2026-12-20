#!/usr/bin/env bun
// Builds the vitrine front end into dist/ — plain static files with no runtime dependencies.
//
//   dist/index.html        landing / install page            (GET /)
//   dist/landing.{js,css}
//   dist/app/index.html    the single-page app shell          (GET /app/*, /v/*, /explore, /login)
//   dist/app/{main.js,app.css}
//   dist/demo/a/**         seeded demo artifacts (served sandboxed; also the landing preview)
//   dist/favicon.svg, llms.txt, ...
//
// The server embeds this folder (packages/server/scripts/gen.ts → src/generated/web.ts) so the
// Worker carries its own UI. A different front end (a Rune/WASM build) can replace dist/ wholesale:
// the contract is only these paths plus the JSON API under /api/v1.
import { cpSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export const WEB_DIR = import.meta.dirname;
export const DIST_DIR = join(WEB_DIR, "dist");

async function bundle(entry: string, outdir: string, name: string): Promise<void> {
  const res = await Bun.build({
    entrypoints: [join(WEB_DIR, entry)],
    outdir: join(DIST_DIR, outdir),
    target: "browser",
    minify: true,
    naming: name,
  });
  if (!res.success) {
    for (const log of res.logs) console.error(log);
    throw new Error(`web build failed: ${entry}`);
  }
}

/** Every file under dir, as sorted `/`-separated paths relative to dir. */
export function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p, base));
    else out.push(relative(base, p).split("\\").join("/"));
  }
  return out.sort();
}

export async function buildWeb(): Promise<string[]> {
  rmSync(DIST_DIR, { recursive: true, force: true });
  mkdirSync(join(DIST_DIR, "app"), { recursive: true });

  cpSync(join(WEB_DIR, "src/landing.html"), join(DIST_DIR, "index.html"));
  cpSync(join(WEB_DIR, "src/shell.html"), join(DIST_DIR, "app/index.html"));
  cpSync(join(WEB_DIR, "public"), DIST_DIR, { recursive: true });

  await bundle("src/app/main.ts", "app", "main.js");
  await bundle("src/app/app.css", "app", "app.css");
  await bundle("src/landing/landing.ts", "", "landing.js");
  await bundle("src/landing/landing.css", "", "landing.css");

  return listFiles(DIST_DIR);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--watch")) {
    const { watch } = await import("node:fs");
    await buildWeb();
    console.log("vitrine web → dist/ (watching)");
    let timer: ReturnType<typeof setTimeout> | null = null;
    watch(join(WEB_DIR, "src"), { recursive: true }, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => buildWeb().then(() => console.log("rebuilt dist/")).catch((e) => console.error(e)), 80);
    });
    watch(join(WEB_DIR, "public"), { recursive: true }, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => buildWeb().then(() => console.log("rebuilt dist/")).catch((e) => console.error(e)), 80);
    });
  } else {
    const files = await buildWeb();
    const bytes = files.reduce((n, f) => n + statSync(join(DIST_DIR, f)).size, 0);
    console.log(`vitrine web → dist/ (${files.length} files, ${(bytes / 1024).toFixed(1)} kB)`);
  }
}
