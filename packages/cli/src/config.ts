import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export interface StoredConfig {
  url?: string;
  token?: string;
}

export interface ResolvedConfig {
  url?: string;
  token?: string;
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

/** Precedence: command-line flags > VITRINE_URL/VITRINE_TOKEN env > config file. */
export function resolveConfig(env: Env, flags: { url?: string; token?: string }): ResolvedConfig {
  const path = configPath(env);
  const file = readConfig(path);
  return {
    url: flags.url || env.VITRINE_URL || file.url,
    token: flags.token || env.VITRINE_TOKEN || file.token,
    path,
  };
}
