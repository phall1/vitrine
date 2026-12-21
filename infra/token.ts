// Prints the admin bootstrap token Alchemy minted for a deployed stage.
// Usage: bun token.ts [stage]   (default: cloudflare)
import { readFileSync } from "node:fs";

const stage = process.argv[2] ?? "cloudflare";
const file = new URL(`./.alchemy/state/vitrine/${stage}/BootstrapToken.json`, import.meta.url);
let text: unknown;
try {
  const state = JSON.parse(readFileSync(file, "utf8")) as { attr?: { text?: unknown } };
  const raw = state.attr?.text;
  text = raw && typeof raw === "object" && "__redacted__" in raw ? (raw as { __redacted__: unknown }).__redacted__ : raw;
} catch {
  console.error(`No bootstrap token in state for stage "${stage}" (deploy that stage first).`);
  process.exit(2);
}
if (typeof text !== "string" || !text) {
  console.error(`Bootstrap token for stage "${stage}" is missing from state.`);
  process.exit(2);
}
console.log(text.startsWith("vt_") ? text : `vt_${text}`);
