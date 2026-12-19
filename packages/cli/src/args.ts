import { parseArgs, type ParseArgsConfig } from "node:util";
import { UsageError } from "./errors";

export type OptionSpec = {
  type: "string" | "boolean";
  short?: string;
  multiple?: boolean;
  /** Shown in help. */
  desc: string;
  /** Placeholder in help, e.g. VERSION. */
  value?: string;
};
export type OptionSpecs = Record<string, OptionSpec>;

export const GLOBAL_OPTIONS: OptionSpecs = {
  json: { type: "boolean", desc: "Machine-readable JSON on stdout (errors too: {error, message, exit_code, ...})" },
  url: { type: "string", value: "URL", desc: "Server origin (overrides VITRINE_URL and config)" },
  token: { type: "string", value: "TOKEN", desc: "API token vt_... (overrides VITRINE_TOKEN and config)" },
  help: { type: "boolean", short: "h", desc: "Show help" },
};

const TAKES_VALUE = new Set(
  Object.entries(GLOBAL_OPTIONS)
    .filter(([, o]) => o.type === "string")
    .flatMap(([k]) => [`--${k}`]),
);

/** Find the command word, allowing global flags (e.g. `--json`, `--url X`) before it. */
export function splitCommand(argv: string[]): { command: string | undefined; rest: string[] } {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a.startsWith("-")) {
      if (TAKES_VALUE.has(a)) i++;
      continue;
    }
    return { command: a, rest: [...argv.slice(0, i), ...argv.slice(i + 1)] };
  }
  return { command: undefined, rest: argv };
}

export type ParsedValues = Record<string, string | boolean | string[] | undefined>;

export function parseCommandArgs(
  options: OptionSpecs,
  args: string[],
): { values: ParsedValues; positionals: string[] } {
  const all: ParseArgsConfig["options"] = {};
  for (const [k, o] of Object.entries({ ...GLOBAL_OPTIONS, ...options })) {
    all[k] = { type: o.type, ...(o.short ? { short: o.short } : {}), ...(o.multiple ? { multiple: true } : {}) };
  }
  try {
    const { values, positionals } = parseArgs({ args, options: all, allowPositionals: true, strict: true });
    return { values: values as ParsedValues, positionals };
  } catch (err) {
    throw new UsageError(cleanParseError(err));
  }
}

function cleanParseError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // Node appends advice about "--" that is noise for CLI users; keep the first sentence.
  return msg.split(/\. To specify|\n/)[0]!.replace(/\.$/, "");
}

export function str(v: ParsedValues[string]): string | undefined {
  return typeof v === "string" ? v : undefined;
}
export function strs(v: ParsedValues[string]): string[] {
  if (Array.isArray(v)) return v;
  return typeof v === "string" ? [v] : [];
}
