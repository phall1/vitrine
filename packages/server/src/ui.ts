// Web surface: the live app shell (embedded by scripts/gen.ts) plus the session login/logout
// endpoints. A server is app-only: `/`, `/app/*`, `/explore`, `/login`, `/publish` and `/v/:id`
// all serve the single-page app. The marketing landing page and seeded demo artifacts belong to
// the static demo worker (packages/web/worker.ts, vitrine.phall.io); they are not served here.
// Everything the app displays comes from /api/v1 — no data is rendered into the shell server-side.
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { SESSION_COOKIE, SESSION_PREFIX, assertSameOrigin, authMiddleware, principalForToken } from "./auth";
import { connectPath } from "./connect";
import { appOrigin, contentOrigin } from "./content";
import { agentGuide, frontDoor } from "./discovery";
import type { AppEnv } from "./env";
import { WEB_ASSETS } from "./generated/web";
import { canView, getArtifact } from "./store";
import { nowIso, randomToken, sha256Hex, ulid } from "./util";

const SESSION_SECONDS = 30 * 86400;

function shellCsp(c: Context<AppEnv>): string {
  // frame-src first token for CONTENT_ORIGIN so a split content host is explicitly allowed;
  // blob: lets the in-browser demo viewer frame browser-published pages.
  const frameSrc = c.env.CONTENT_ORIGIN ? `${contentOrigin(c)} 'self' blob:` : "'self' blob:";
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `frame-src ${frameSrc}`,
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function noStoreHtmlHeaders(c: Context<AppEnv>): Headers {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": shellCsp(c),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    // `same-origin`, not `no-referrer`: a no-referrer document makes browsers send `Origin: null`
    // on same-origin form POSTs (login/logout), which the same-origin guard rightly rejects.
    "Referrer-Policy": "same-origin",
    "Cache-Control": "no-store",
    Vary: "Accept",
    Link: '</llms.txt>; rel="alternate"; type="text/markdown"; title="For agents"',
  });
  return headers;
}

type AssetKind = "html" | "static";

/** Embedded assets are text, or base64 for binary files (wasm, images, fonts). */
export function decodeAssetBody(asset: { body: string; encoding?: string }): string | Uint8Array {
  return asset.encoding === "base64" ? Uint8Array.from(atob(asset.body), (ch) => ch.charCodeAt(0)) : asset.body;
}

function serveAsset(c: Context<AppEnv>, path: string, kind: AssetKind, status = 200): Response {
  const asset = WEB_ASSETS[path];
  if (!asset) return c.json({ error: "not_found", message: "not found" }, 404);
  const headers =
    kind === "html"
      ? noStoreHtmlHeaders(c)
      : new Headers({
          "Content-Type": asset.content_type,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "public, max-age=300",
        });
  const body = decodeAssetBody(asset);
  return new Response(c.req.method === "HEAD" ? null : body, { status, headers });
}

const shell = (c: Context<AppEnv>, status = 200) => serveAsset(c, "app/index.html", "html", status);

/**
 * The cookie never holds the pasted token: login mints a session token (ses_…) that expires with the
 * cookie, dies with its parent token, and is revoked by logout.
 */
async function mintSession(c: Context<AppEnv>, found: { principal: string; id: string; parent: string | null }): Promise<string> {
  const secret = randomToken("vt_");
  const id = `${SESSION_PREFIX}${ulid()}`;
  const now = nowIso();
  const expires = new Date(Date.now() + SESSION_SECONDS * 1000).toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO tokens (id, secret_hash, principal, name, created_at) VALUES (?, ?, ?, 'login session', ?)").bind(
      id,
      await sha256Hex(secret),
      found.principal,
      now,
    ),
    c.env.DB.prepare("INSERT INTO token_sessions (token_id, parent_id, expires_at) VALUES (?, ?, ?)").bind(id, found.parent ?? found.id, expires),
  ]);
  return secret;
}

export const ui = new Hono<AppEnv>();
ui.use("*", authMiddleware);

// ---- static front end (app origin only; the content host is filtered in index.ts) ----

/** Any embedded asset except the app shell HTML entry point (served explicitly). */
const isStaticWebAsset = (path: string): boolean =>
  !!WEB_ASSETS[path] && path !== "app/index.html";

// Front-end-build agnostic static serving: whatever the embedded app tree ships (vanilla JS/CSS,
// a Rune/WASM bundle, fonts, images) is served here; SPA routes below serve the explicit shell.
ui.use("*", async (c, next) => {
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    let path = "";
    try {
      path = decodeURIComponent(new URL(c.req.url).pathname.replace(/^\/+/, ""));
    } catch {
      path = "";
    }
    if (!path.includes("..") && !path.includes("\\") && isStaticWebAsset(path)) {
      return serveAsset(c, path, "static");
    }
  }
  await next();
});

// ---- app shell (SPA routes) ----

// `/` is where someone who knows only the hostname starts. A browser gets the app; anything that
// doesn't ask for HTML is an agent or a script and gets the agent guide. When the app is behind
// Cloudflare Access, a browser that isn't signed in gets a page it can read instead of a shell whose
// assets it can't load.
ui.on(["GET", "HEAD"], "/", (c) => {
  if (!c.req.header("accept")?.includes("text/html")) return agentGuide(c);
  const behindAccess = !!(c.env.ACCESS_TEAM_DOMAIN && c.env.ACCESS_AUD);
  return behindAccess && !c.get("auth") ? frontDoor(c) : shell(c);
});

for (const path of ["/app", "/app/*", "/explore", "/publish", "/login"]) {
  ui.on(["GET", "HEAD"], path, (c) => shell(c));
}

// The SPA fetches /api/v1/artifacts/:id/viewer to render; check visibility here so private and
// missing artifacts still answer 404 to a direct navigation (and to link unfurlers).
ui.on(["GET", "HEAD"], "/v/:id", async (c) => {
  const auth = c.get("auth");
  const a = await getArtifact(c.env, c.req.param("id"));
  return shell(c, a && canView(a, auth) ? 200 : 404);
});

// ---- session endpoints ----

// Login and logout always need same-origin (login CSRF: a foreign page must not sign you in as someone else).
ui.post("/login", async (c) => {
  assertSameOrigin(c);
  const form = await c.req.formData();
  const token = String(form.get("token") ?? "").trim();
  const found = token ? await principalForToken(c.env, token) : null;
  const next = connectPath(form.get("next"), appOrigin(c));
  if (!found) return c.redirect(next ?? "/login?error=1", 303);
  setCookie(c, SESSION_COOKIE, await mintSession(c, found), {
    httpOnly: true,
    sameSite: "Strict",
    secure: new URL(c.req.url).protocol === "https:" || appOrigin(c).startsWith("https:"),
    path: "/",
    maxAge: SESSION_SECONDS,
  });
  return c.redirect(next ?? "/app/", 303);
});

ui.post("/logout", async (c) => {
  assertSameOrigin(c);
  const cookie = getCookie(c, SESSION_COOKIE);
  if (cookie) {
    await c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE secret_hash = ? AND substr(id, 1, 4) = ? AND revoked_at IS NULL")
      .bind(nowIso(), await sha256Hex(cookie), SESSION_PREFIX)
      .run();
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.redirect("/", 303);
});
