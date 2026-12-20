import { spawnSync } from "node:child_process";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

export class CommandError extends Data.TaggedError("CommandError")<{
  readonly message: string;
}> {}

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run a command without a shell. Never throws; inspect `code`. */
export const run = (cmd: string, args: readonly string[]): Effect.Effect<CommandResult> =>
  Effect.sync(() => {
    const r = spawnSync(cmd, args, { encoding: "utf8" });
    return {
      code: r.status ?? (r.error ? 127 : 1),
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? (r.error ? String(r.error) : ""),
    };
  });

/** Run a command and fail with CommandError on a non-zero exit. */
export const runOk = (cmd: string, args: readonly string[]) =>
  run(cmd, args).pipe(
    Effect.flatMap((r) =>
      r.code === 0
        ? Effect.succeed(r)
        : Effect.fail(
            new CommandError({
              message: `${cmd} ${args.join(" ")} exited ${r.code}: ${(r.stderr || r.stdout).trim()}`,
            }),
          ),
    ),
  );
