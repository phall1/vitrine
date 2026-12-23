// A bare HoloRune world (`holo export`): vitrine shows it in the shared player, so it needs no page.

const EDGE_BYTES = 1024;
const FIRST = /^\s*\{\s*"format"\s*:\s*"holorune\.world\/1"/;
const LAST = /"format"\s*:\s*"holorune\.world\/1"\s*\}\s*$/;

/** Whether a file says it is a HoloRune world. Worlds run to 32 MiB, so only the two ends are read; the player checks the rest. */
export function isHoloruneWorld(file: string | Uint8Array): boolean {
  const text = (part: string | Uint8Array) => (typeof part === "string" ? part : new TextDecoder().decode(part));
  return FIRST.test(text(file.slice(0, EDGE_BYTES))) || LAST.test(text(file.slice(-EDGE_BYTES)));
}
