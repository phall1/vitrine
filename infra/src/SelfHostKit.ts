/**
 * SelfHostKit — writes the host-agnostic part of a portable vitrine deployment
 * kit: the Miniflare runner, package manifest, env file, Dockerfile and README
 * around an already-bundled Worker (`WorkerBundle`). The directory is plain
 * files: run it with `bun --env-file=vitrine.env serve.ts`, bake it into a
 * container, or lift it onto any VM / platform with Bun.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { CommandError } from "./exec.ts";

export interface SelfHostKitProps {
  /** Directory to write the kit into (also contains `worker/` from WorkerBundle). */
  dir: string;
  /** Absolute path to the shared runner (`infra/runtime/serve.ts`). */
  runnerSource: string;
  /** Miniflare version to pin in the kit's package.json. */
  miniflareVersion: string;
  /** Workerd compatibility. */
  compatibility: { date: string; flags: readonly string[] };
  port: number;
  host: string;
  appOrigin: string;
  /** Bootstrap admin token; written only to the 0600 env file. */
  bootstrapToken: Redacted.Redacted<string> | string;
  /** Extra WORKER_VAR_* values (ADMINS, ACCESS_*, TRUST_IDENTITY_HEADER, ...). */
  workerVars?: Record<string, string | undefined>;
}

export interface SelfHostKitAttributes {
  dir: string;
  envFile: string;
  readme: string;
  dockerfile: string;
  runner: string;
}

export type SelfHostKit = Resource<"Vitrine.SelfHostKit", SelfHostKitProps, SelfHostKitAttributes>;
export const SelfHostKit = Resource<SelfHostKit>("Vitrine.SelfHostKit");

const envLine = (key: string, value: string) => `${key}=${value.includes("\n") ? JSON.stringify(value) : value}`;

const renderEnv = (props: SelfHostKitProps): string => {
  const token = Redacted.isRedacted(props.bootstrapToken) ? Redacted.value(props.bootstrapToken) : props.bootstrapToken;
  const lines = [
    "# vitrine portable self-host config (contains a secret; keep it 0600, never commit it).",
    "VITRINE_SCRIPT=./worker/worker.mjs",
    "VITRINE_STATE_DIR=./state",
    envLine("VITRINE_HOST", props.host),
    envLine("VITRINE_PORT", String(props.port)),
    envLine("VITRINE_COMPAT_DATE", props.compatibility.date),
    envLine("VITRINE_COMPAT_FLAGS", props.compatibility.flags.join(",")),
  ];
  const vars: Record<string, string | undefined> = {
    APP_ORIGIN: props.appOrigin,
    BOOTSTRAP_TOKEN: token,
    ...props.workerVars,
  };
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined) lines.push(envLine(`WORKER_VAR_${key}`, value));
  }
  return lines.join("\n") + "\n";
};

const renderReadme = (props: SelfHostKitProps): string => `# vitrine (portable self-host kit)

This directory is a complete vitrine server: the bundled Worker, the Miniflare
(workerd) runner, persisted local D1/R2 state, and a bootstrap admin token. It
runs on any machine with Bun — a laptop, a VM, a container — with no
Cloudflare account or other hosted service required.

## Run directly

\`\`\`sh
bun install
bun --env-file=vitrine.env serve.ts
\`\`\`

Then open ${props.appOrigin} (set \`VITRINE_HOST=127.0.0.1\` behind a reverse
proxy, or \`0.0.0.0\` in a container). State lives in \`./state\` next to this
file; back that directory up. The admin bearer token is in \`vitrine.env\`
(\`WORKER_VAR_BOOTSTRAP_TOKEN=vt_...\`); rotate it by editing the file and
restarting.

## Run in a container

\`\`\`sh
docker build -t vitrine .
docker run -p 8790:8790 -v vitrine-state:/app/state vitrine
\`\`\`

The image sets \`VITRINE_HOST=0.0.0.0\`. Put your TLS-terminating reverse proxy in
front and set \`WORKER_VAR_APP_ORIGIN\` to the public origin so the Worker's Host
allowlist matches it.

## Login federation

Humans can sign in with a pasted token (\`/\` → Sign in), or you can put an
authenticating proxy in front and set \`WORKER_VAR_TRUST_IDENTITY_HEADER=X-Auth-Request-Email\`
(oauth2-proxy, Pomerium, Authelia, ...). The header is honored only on
\`APP_ORIGIN\`'s exact host and must carry an email. If your proxy also proxies
\`/api/*\` and \`/mcp\`, bearer clients keep working with \`Authorization: Bearer vt_…\`.

## API, CLI, MCP

- HTTP API: <app origin>/api/v1
- MCP: <app origin>/mcp (clients sign in through the browser, or send \`Authorization: Bearer vt_...\`)
- CLI: \`curl -fsSL <app origin>/cli/vitrine.js -o vitrine && chmod +x vitrine && ./vitrine login\` (needs Bun)
`;

const renderDockerfile = (): string => `FROM oven/bun:1-slim
WORKDIR /app
COPY package.json ./
RUN bun install --production
COPY . .
ENV NODE_ENV=production VITRINE_HOST=0.0.0.0
EXPOSE 8790
VOLUME /app/state
CMD ["bun", "--env-file=vitrine.env", "serve.ts"]
`;

const writeKit = (props: SelfHostKitProps) =>
  Effect.try({
    try: () => {
      mkdirSync(props.dir, { recursive: true });
      const runner = join(props.dir, "serve.ts");
      copyFileSync(props.runnerSource, runner);
      chmodSync(runner, 0o755);
      const envFile = join(props.dir, "vitrine.env");
      writeFileSync(envFile, renderEnv(props), { mode: 0o600 });
      chmodSync(envFile, 0o600);
      const readme = join(props.dir, "README.md");
      writeFileSync(readme, renderReadme(props));
      const dockerfile = join(props.dir, "Dockerfile");
      writeFileSync(dockerfile, renderDockerfile());
      writeFileSync(join(props.dir, ".dockerignore"), "state\nnode_modules\n.env\n");
      writeFileSync(
        join(props.dir, "package.json"),
        JSON.stringify(
          {
            name: "vitrine-selfhost",
            private: true,
            type: "module",
            description: "Portable self-host kit for vitrine (Worker bundle + Miniflare runner).",
            scripts: { start: "bun --env-file=vitrine.env serve.ts" },
            dependencies: { miniflare: props.miniflareVersion },
          },
          null,
          2,
        ) + "\n",
      );
      return { dir: props.dir, envFile, readme, dockerfile, runner };
    },
    catch: (e) =>
      new CommandError({ message: `writing portable kit failed: ${e instanceof Error ? e.message : String(e)}` }),
  });

export const SelfHostKitProvider = () =>
  Provider.succeed(SelfHostKit, {
    read: ({ output }) =>
      Effect.sync(() =>
        output && existsSync(output.envFile) && existsSync(output.runner) ? output : undefined,
      ),
    reconcile: ({ news }) => writeKit(news),
    // The kit contains the bootstrap secret and user state dir; leave it on disk if the resource leaves state.
    delete: () => Effect.void,
  });
