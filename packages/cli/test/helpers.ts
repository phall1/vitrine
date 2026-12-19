import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "../src/cli";

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
  bytes: Uint8Array;
  json: any;
}
export type Runner = (args: string[], opts?: { stdin?: string; env?: Record<string, string>; cwd?: string }) => Promise<Result>;

export function tmp(prefix = "vitrine-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function finish(code: number, out: Uint8Array, stderr: string): Result {
  const stdout = new TextDecoder().decode(out);
  let json: any;
  try {
    json = JSON.parse(stdout);
  } catch {
    json = undefined;
  }
  return { code, stdout, stderr, bytes: out, json };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/** Runs `run()` in-process with an isolated HOME and the given base env. */
export function inProcessRunner(baseEnv: Record<string, string>): Runner {
  const home = tmp("vitrine-home-");
  return async (args, opts = {}) => {
    const out: Uint8Array[] = [];
    let err = "";
    const code = await run(args, {
      env: { HOME: home, ...baseEnv, ...opts.env },
      cwd: opts.cwd ?? process.cwd(),
      stdout: (c) => void out.push(typeof c === "string" ? new TextEncoder().encode(c) : c),
      stderr: (c) => void (err += c),
      readStdin: () => opts.stdin ?? "",
    });
    return finish(code, concat(out), err);
  };
}

const BIN = resolve(import.meta.dir, "../src/bin.ts");

/** Runs the real CLI as a subprocess (bun, or node on the built dist when VITRINE_TEST_NODE=1). */
export function processRunner(baseEnv: Record<string, string>): Runner {
  const home = tmp("vitrine-home-");
  const cmd = process.env.VITRINE_TEST_NODE
    ? ["node", resolve(import.meta.dir, "../dist/vitrine.js")]
    : [process.execPath, BIN];
  return async (args, opts = {}) => {
    const p = Bun.spawn([...cmd, ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: home, ...baseEnv, ...opts.env },
      cwd: opts.cwd ?? process.cwd(),
      stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).arrayBuffer(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return finish(code, new Uint8Array(out), err);
  };
}

// 1x1 transparent PNG: contains NUL bytes, must round-trip as base64.
export const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

export function makeSite(): string {
  const dir = tmp("vitrine-site-");
  writeFileSync(join(dir, "index.html"), `<!doctype html><html><head><title>CLI test page</title><link rel="stylesheet" href="css/site.css"></head><body><h1>Hello</h1><img src="img/dot.png"></body></html>`);
  mkdirSync(join(dir, "css"));
  writeFileSync(join(dir, "css", "site.css"), "body { color: #222; }\n");
  mkdirSync(join(dir, "img"));
  writeFileSync(join(dir, "img", "dot.png"), PNG);
  writeFileSync(join(dir, ".secret"), "nope");
  mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "x", "index.js"), "nope");
  return dir;
}
