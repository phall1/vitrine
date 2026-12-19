// `bun run dev`: wrangler dev with persisted local D1/R2 under .wrangler/state.
// Env: PORT (8787), HOST (127.0.0.1), VITRINE_BOOTSTRAP_TOKEN (else a token persisted in
// .wrangler/dev-bootstrap-token), APP_ORIGIN, CONTENT_ORIGIN, TRUST_TAILSCALE_HEADERS, PERSIST_DIR.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
await import("./gen.ts");

const tokenFile = join(root, ".wrangler/dev-bootstrap-token");
let token = process.env.VITRINE_BOOTSTRAP_TOKEN;
if (!token) {
  if (existsSync(tokenFile)) token = readFileSync(tokenFile, "utf8").trim();
  else {
    token = "vt_dev_" + crypto.randomUUID().replace(/-/g, "");
    mkdirSync(dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  }
}

const port = process.env.PORT ?? "8787";
const host = process.env.HOST ?? "127.0.0.1";
const vars: Record<string, string | undefined> = {
  BOOTSTRAP_TOKEN: token,
  APP_ORIGIN: process.env.APP_ORIGIN,
  CONTENT_ORIGIN: process.env.CONTENT_ORIGIN,
  TRUST_TAILSCALE_HEADERS: process.env.TRUST_TAILSCALE_HEADERS,
};
const args = ["dev", "--port", port, "--ip", host, "--persist-to", process.env.PERSIST_DIR ?? join(root, ".wrangler/state")];
for (const [k, v] of Object.entries(vars)) if (v) args.push("--var", `${k}:${v}`);

const wrangler = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin/wrangler.js");
console.log(`vitrine dev → http://${host}:${port}  bootstrap token: ${token}`);
const child = spawn("node", [wrangler, ...args, ...process.argv.slice(2)], { cwd: root, stdio: "inherit" });
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => child.kill(sig));
child.on("exit", (code) => process.exit(code ?? 0));
