import { VitrineClient } from "@vitrine/shared";
import { resolveConfig, type ResolvedConfig } from "./config";
import { AuthError } from "./errors";
import type { ParsedValues } from "./args";
import { str } from "./args";

export interface IO {
  env: Record<string, string | undefined>;
  cwd: string;
  stdout: (chunk: string | Uint8Array) => void;
  stderr: (chunk: string) => void;
  readStdin: () => string;
  fetch?: typeof fetch;
}

export class Ctx {
  readonly json: boolean;
  readonly cfg: ResolvedConfig;
  /** Artifact id the command is acting on, for error hints. */
  artifactId: string | undefined;
  /** Base version the command sent, for conflict hints. */
  baseVersion: string | undefined;
  /** Command-specific retry hint shown on 409. */
  conflictHint: string | undefined;

  constructor(
    readonly io: IO,
    values: ParsedValues,
    readonly version: string,
  ) {
    this.json = values.json === true;
    this.cfg = resolveConfig(io.env, { url: str(values.url), token: str(values.token) });
  }

  client(opts: { auth?: boolean } = {}): VitrineClient {
    const { url, token } = this.cfg;
    if (!url) {
      throw new AuthError(
        "no server configured. Run `vitrine login --url <server>`, or set VITRINE_URL and VITRINE_TOKEN",
      );
    }
    if (opts.auth !== false && !token) {
      throw new AuthError("not logged in. Run `vitrine login --start` and show the person the link, then `vitrine login --finish`; or set VITRINE_TOKEN");
    }
    return new VitrineClient({ url, token: opts.auth === false ? undefined : token, fetch: this.io.fetch, userAgent: `vitrine-cli/${this.version}` });
  }

  out(text: string): void {
    this.io.stdout(text.endsWith("\n") ? text : text + "\n");
  }

  /** Print `data` as JSON with --json, else the human rendering. */
  result(data: unknown, human: () => string): void {
    this.out(this.json ? JSON.stringify(data, null, 2) : human());
  }
}
