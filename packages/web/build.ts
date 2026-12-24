#!/usr/bin/env bun
// Builds the vitrine front end into dist/ — plain static files with no runtime dependencies.
//
//   dist/index.html        static demo landing / install page  (vitrine.phall.io GET / only)
//   dist/landing.{js,css}
//   dist/app/index.html    live app shell                       (server GET /, /app/*, /v/*, /explore, /login, /publish)
//   dist/app/{main.js,app.css}
//   dist/demo/a/**         seeded static demo artifacts         (vitrine.phall.io GET /demo/*, sandboxed)
//   dist/favicon.svg, llms.txt, ...
//
// The live server embeds the app assets from this folder (packages/server/scripts/gen.ts →
// src/generated/web.ts, excluding the static-demo-only landing and demo tree); the static demo
// Worker serves dist/ directly. A different front end (a Rune/WASM build) can replace dist/ wholesale:
// point VITRINE_WEB_DIST at a prebuilt directory; the contract is REQUIRED_FRONTEND_FILES in
// contract.ts plus the JSON API under /api/v1 (see docs/FRONTEND.md).
import { cpSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { listFiles } from "./contract.ts";

export { listFiles };
export const WEB_DIR = import.meta.dirname;
export const DIST_DIR = join(WEB_DIR, "dist");

/** A prebuilt front-end tree named by VITRINE_WEB_DIST, bypassing the default build; else undefined. */
export const frontendDistOverride = (env: Record<string, string | undefined> = process.env): string | undefined => {
  const dir = env.VITRINE_WEB_DIST?.trim();
  return dir ? resolve(dir) : undefined;
};

async function buildBlood(out: string): Promise<void> {
  const dir = join(WEB_DIR, "../blood");
  const linker = join(dir, "wasm-ld.sh");
  const proc = Bun.spawn(["blood", "build", "vitrine_web.vw_turn", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", out], {
    cwd: dir,
    env: { ...process.env, PATH: `${process.env.HOME}/.blood/bin:${process.env.PATH ?? ""}`, BLOOD_WASM_LD: linker },
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await proc.exited) !== 0) throw new Error("blood build failed — install Blood from https://blood-lang.org");
}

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

export async function buildWeb(): Promise<string[]> {
  rmSync(DIST_DIR, { recursive: true, force: true });
  mkdirSync(join(DIST_DIR, "app"), { recursive: true });

  cpSync(join(WEB_DIR, "src/landing.html"), join(DIST_DIR, "index.html"));
  cpSync(join(WEB_DIR, "src/shell.html"), join(DIST_DIR, "app/index.html"));
  cpSync(join(WEB_DIR, "public"), DIST_DIR, { recursive: true });

  await bundle("src/app/main.ts", "app", "main.js");
  await bundle("src/app/app.css", "app", "app.css");
  await buildBlood(join(DIST_DIR, "app/app.wasm"));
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
