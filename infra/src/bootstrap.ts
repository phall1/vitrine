// Shared bootstrap admin token: minted once per stage and kept in Alchemy state
// (`vt_…` like API tokens). Hosters pass it to the Worker as a secret binding.
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export const bootstrapToken = Random("BootstrapToken", { bytes: 32 }).pipe(
  Effect.map((r) => r.text.pipe(Output.map((t) => Redacted.make(`vt_${Redacted.value(t)}`)))),
);
