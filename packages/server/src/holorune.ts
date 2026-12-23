// HoloRune worlds: a world published on its own gets a page that opens it in the shared player.
// The player is served from the content origin at /a/-/holorune/<build>/<file> ("-" is never an artifact id).
import type { Context } from "hono";
import { isHoloruneWorld } from "../../shared/src/holorune";
import { contentHeaders } from "./content";
import type { AppEnv } from "./env";
import { PLAYER_FILES, PLAYER_PAGE, PLAYER_PAGE_HASHES } from "./generated/holorune";
import type { FileMap, InputFile } from "./store";

/**
 * Given one bare world, stores it as world.json and adds the player's page. A version with a page
 * its owner wrote keeps it, and the world stays an ordinary file there. Says whether it did so.
 */
export function placeWorld(files: InputFile[], existing: FileMap = {}): boolean {
  const [world] = files;
  if (files.length !== 1 || !isHoloruneWorld(world.bytes)) return false;
  const index = existing["index.html"];
  if (index && !PLAYER_PAGE_HASHES.includes(index.sha256)) return false;
  world.path = "world.json";
  files.push({ path: "index.html", bytes: new TextEncoder().encode(PLAYER_PAGE) });
  return true;
}

/** One file of a shipped player, or null. A build's files never change. */
export function playerFile(c: Context<AppEnv>, path: string): Response | null {
  const file = Object.hasOwn(PLAYER_FILES, path) ? PLAYER_FILES[path] : undefined;
  if (!file) return null;
  const headers = new Headers({ "Content-Type": file.content_type, "Cache-Control": "public, max-age=31536000, immutable" });
  contentHeaders(headers);
  const body = Uint8Array.from(atob(file.body), (ch) => ch.charCodeAt(0));
  headers.set("Content-Length", String(body.byteLength));
  return new Response(c.req.method === "HEAD" ? null : body, { headers });
}
