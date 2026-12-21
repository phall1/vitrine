// `bun run dev`: the Worker under Miniflare (scripts/worker.ts) with persisted local D1/R2 under
// .mf/state, rebuilt and reloaded when src/ changes.
// Env: PORT (8787), HOST (127.0.0.1), VITRINE_BOOTSTRAP_TOKEN (else a token persisted in
// .mf/dev-bootstrap-token), APP_ORIGIN, CONTENT_ORIGIN, TRUST_TAILSCALE_HEADERS, PERSIST_DIR.
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LogLevel } from "miniflare";
import { bundle, miniflareOptions, root, startWorker } from "./worker.ts";

await import("./gen.ts");

const tokenFile = join(root, ".mf/dev-bootstrap-token");
let token = process.env.VITRINE_BOOTSTRAP_TOKEN;
if (!token) {
  if (existsSync(tokenFile)) token = readFileSync(tokenFile, "utf8").trim();
  else {
    token = "vt_dev_" + crypto.randomUUID().replace(/-/g, "");
    mkdirSync(dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  }
}

const opts = {
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? "127.0.0.1",
  persist: process.env.PERSIST_DIR ?? join(root, ".mf/state"),
  buildDir: join(root, ".mf/build"),
  logLevel: LogLevel.INFO,
  vars: {
    BOOTSTRAP_TOKEN: token,
    APP_ORIGIN: process.env.APP_ORIGIN,
    CONTENT_ORIGIN: process.env.CONTENT_ORIGIN,
    TRUST_TAILSCALE_HEADERS: process.env.TRUST_TAILSCALE_HEADERS,
  },
};

const { mf, url } = await startWorker(opts);
console.log(`vitrine dev → ${url.href}  bootstrap token: ${token}`);

let timer: Timer | undefined;
watch(join(root, "src"), { recursive: true }, () => {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    try {
      await mf.setOptions(miniflareOptions(await bundle(opts.buildDir), opts));
      console.log("[vitrine] reloaded");
    } catch (e) {
      console.error(`[vitrine] reload failed: ${e instanceof Error ? e.message : e}`);
    }
  }, 100);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await mf.dispose();
    process.exit(0);
  });
}
