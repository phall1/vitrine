import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

/** A login waiting for a person to approve it (`vitrine login --start`). */
export interface PendingLogin {
  url: string;
  device_code: string;
  interval: number;
  expires_at: string;
}

export interface StoredConfig {
  url?: string;
  token?: string;
  pending?: PendingLogin;
}

export interface ResolvedConfig {
  url?: string;
  token?: string;
  /** The token came from --token or VITRINE_TOKEN, not from the config file. */
  tokenGiven: boolean;
  path: string;
}

type Env = Record<string, string | undefined>;

/** ~/.config/vitrine/config.json, honouring XDG_CONFIG_HOME and VITRINE_CONFIG. */
export function configPath(env: Env): string {
  if (env.VITRINE_CONFIG) return env.VITRINE_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "vitrine", "config.json");
}

export function readConfig(path: string): StoredConfig {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    return j && typeof j === "object" ? (j as StoredConfig) : {};
  } catch {
    return {};
  }
}

export function writeConfig(path: string, cfg: StoredConfig): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

// A server fills this in when it serves the CLI at /cli/vitrine.js, so a downloaded copy knows its server.
const SERVED_FROM: string = "{{ORIGIN}}";

const sameServer = (a: string, b: string | undefined) => a.replace(/\/+$/, "") === b?.replace(/\/+$/, "");

/** Precedence: command-line flags > VITRINE_URL/VITRINE_TOKEN env > config file > the server this copy came from. */
export function resolveConfig(env: Env, flags: { url?: string; token?: string }): ResolvedConfig {
  const path = configPath(env);
  const file = readConfig(path);
  const url = flags.url || env.VITRINE_URL || file.url || (/^https?:/.test(SERVED_FROM) ? SERVED_FROM : undefined);
  // A saved token is for the server it was saved with; never send it to another one.
  const saved = !file.url || sameServer(file.url, url) ? file.token : undefined;
  return {
    url,
    token: flags.token || env.VITRINE_TOKEN || saved,
    tokenGiven: !!(flags.token || env.VITRINE_TOKEN),
    path,
  };
}
