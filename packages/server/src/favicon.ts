// The vitrine mark: a glass display case with a brass frame and a glint. Served at /favicon.ico and
// /favicon.svg on both the app and the content origin, so raw artifacts don't log a favicon 404.
import type { Context } from "hono";
import { contentHeaders, isContentHost } from "./content";
import type { AppEnv } from "./env";

export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
<rect width="32" height="32" rx="7" fill="#1c1a16"/>
<rect x="8.5" y="5.5" width="15" height="21" rx="1" fill="#2a2620" stroke="#c6a15a" stroke-width="2"/>
<path d="M12.5 20.5 19.5 10" stroke="#f1ece1" stroke-width="1.8" stroke-linecap="round" opacity=".8"/>
<path d="M15.5 21.5 19.5 15.5" stroke="#f1ece1" stroke-width="1.2" stroke-linecap="round" opacity=".45"/>
<rect x="6" y="26" width="20" height="2.5" rx="1" fill="#e2774c"/>
</svg>
`;

export function serveFavicon(c: Context<AppEnv>): Response {
  const headers = new Headers({ "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
  if (isContentHost(c)) contentHeaders(headers);
  else headers.set("X-Content-Type-Options", "nosniff");
  return new Response(c.req.method === "HEAD" ? null : FAVICON_SVG, { headers });
}
