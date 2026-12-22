import { readFileSync } from "node:fs";
import { VitrineApiError } from "@vitrine/shared";
import { GLOBAL_OPTIONS, parseCommandArgs, splitCommand, type OptionSpecs } from "./args";
import { COMMANDS, findCommand, type CommandDef } from "./commands";
import { Ctx, type IO } from "./context";
import { EXIT, UsageError, exitCodeFor } from "./errors";
import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;

function optionLines(opts: OptionSpecs): string[] {
  const rows = Object.entries(opts).map(([k, o]) => {
    const flag = `${o.short ? `-${o.short}, ` : ""}--${k}${o.value ? ` ${o.value}` : ""}`;
    return [flag, o.desc + (o.multiple ? " [repeatable]" : "")] as const;
  });
  const w = Math.max(...rows.map(([f]) => f.length));
  return rows.map(([f, d]) => `  ${f.padEnd(w)}  ${d}`);
}

export function mainHelp(): string {
  const w = Math.max(...COMMANDS.map((c) => c.name.length));
  return [
    `vitrine ${VERSION} — publish HTML artifacts to a vitrine server and share a link`,
    "",
    "Usage: vitrine <command> [args] [--json] [--url URL] [--token TOKEN]",
    "",
    "Commands:",
    ...COMMANDS.map((c) => `  ${c.name.padEnd(w)}  ${c.summary}`),
    "",
    "Global options:",
    ...optionLines(GLOBAL_OPTIONS),
    "  -v, --version  Print the CLI version",
    "",
    "Setup:",
    "  vitrine login --url https://your-server     # prints a link; a person approves it in their browser",
    "  Or export VITRINE_URL and VITRINE_TOKEN.",
    "  Config: ~/.config/vitrine/config.json. Precedence: flags > env > config file.",
    "",
    "Typical flow:",
    "  vitrine guide                                   # read the publishing rules once",
    "  vitrine publish ./page.html --title 'My page'   # create; prints id, version, viewer URL",
    "  vitrine edit ID --base VERSION --old 'x' --new 'y'",
    "  vitrine publish ./dir --id ID --base VERSION    # new version from a directory",
    "  vitrine share ID unlisted                       # anyone with the link can view",
    "",
    "Concurrency: every write that changes content takes --base (the version you read). If the artifact",
    "changed since, the CLI exits 3 and prints the live version: re-read, reapply, retry with that --base.",
    "",
    "Exit codes: 0 ok, 1 other error, 2 usage error, 3 conflict (stale --base), 4 auth (missing/bad token).",
    "Run `vitrine <command> --help` for details and examples.",
  ].join("\n");
}

export function commandHelp(c: CommandDef): string {
  return [
    `Usage: ${c.usage}`,
    "",
    c.summary + ".",
    ...(c.description ? ["", c.description] : []),
    ...(Object.keys(c.options).length ? ["", "Options:", ...optionLines(c.options)] : []),
    "",
    "Global options:",
    ...optionLines(GLOBAL_OPTIONS),
    ...(c.examples?.length ? ["", "Examples:", ...c.examples.map((e) => `  ${e}`)] : []),
  ].join("\n");
}

/** Run the CLI; returns the process exit code. Never calls process.exit. */
export async function run(argv: string[], io: IO): Promise<number> {
  const { command, rest } = splitCommand(argv);
  const wantsJson = argv.includes("--json");
  if (!command) {
    if (rest.includes("--version") || rest.includes("-v")) {
      io.stdout(VERSION + "\n");
      return EXIT.ok;
    }
    const bare = rest.length === 0 || rest.includes("--help") || rest.includes("-h");
    (bare ? io.stdout : io.stderr)(mainHelp() + "\n");
    return bare ? EXIT.ok : EXIT.usage;
  }
  if (command === "help") {
    const c = rest[0] ? findCommand(rest[0]) : undefined;
    io.stdout((c ? commandHelp(c) : mainHelp()) + "\n");
    return EXIT.ok;
  }
  const def = findCommand(command);
  if (!def) {
    return reportError(io, wantsJson, new UsageError(`unknown command: ${command}`, "Run `vitrine --help` for the command list."));
  }
  let ctx: Ctx | undefined;
  try {
    const { values, positionals } = parseCommandArgs(def.options, rest);
    if (values.help) {
      io.stdout(commandHelp(def) + "\n");
      return EXIT.ok;
    }
    const [min, max] = def.args;
    if (positionals.length < min || positionals.length > max) {
      throw new UsageError(
        positionals.length < min ? "missing argument(s)" : `unexpected argument: ${positionals[max]}`,
        `Usage: ${def.usage}\nRun \`vitrine ${def.name} --help\` for details.`,
      );
    }
    ctx = new Ctx(io, values, VERSION);
    await def.run(ctx, positionals, values);
    return EXIT.ok;
  } catch (err) {
    return reportError(io, wantsJson, err, ctx);
  }
}

function reportError(io: IO, json: boolean, err: unknown, ctx?: Ctx): number {
  const code = exitCodeFor(err);
  const e = err instanceof Error ? err : new Error(String(err));
  let hint = err instanceof UsageError ? err.hint : undefined;
  let message = e.message;
  const extra: Record<string, unknown> = {};
  if (err instanceof VitrineApiError) {
    Object.assign(extra, err.body ?? {}, { status: err.status });
    if (err.status === 409) {
      const live = err.liveVersion;
      message = `conflict: ${ctx?.baseVersion ? `base ${ctx.baseVersion} is not live` : "base version is not live"}${live ? `; live version is ${live}` : ` (${err.message})`}`;
      hint = ctx?.conflictHint ? ctx.conflictHint.replace("<live_version>", live ?? "<live_version>") : `Retry with --base ${live ?? "<live_version>"} after re-reading the artifact.`;
    } else if (err.status === 401) {
      hint = "Get a new token: `vitrine login --start` prints a link for the person to approve, then `vitrine login --finish`.";
    } else if (err.status === 403) {
      hint = "You are logged in, but not allowed to do this.";
    } else if (Array.isArray(err.body?.topics) && err.body.topics.length) {
      hint = `Topics: ${err.body.topics.join(", ")}`;
    } else if (err.code === "not_found") {
      hint = "Check the id with `vitrine ls` (and the path with `vitrine get`/`vitrine pull`).";
    }
  }
  const errCode = err instanceof VitrineApiError ? err.code : err instanceof UsageError ? "usage" : code === EXIT.auth ? "auth" : "error";
  if (json) {
    io.stdout(JSON.stringify({ ...extra, error: errCode, message, ...(hint ? { hint } : {}), exit_code: code }, null, 2) + "\n");
  } else {
    io.stderr(`error: ${message}\n${hint ? `hint: ${hint}\n` : ""}`);
  }
  return code;
}

export function nodeIO(): IO {
  return {
    env: process.env,
    cwd: process.cwd(),
    stdout: (c) => void process.stdout.write(c),
    stderr: (c) => void process.stderr.write(c),
    readStdin: () => readFileSync(0, "utf8"),
  };
}
