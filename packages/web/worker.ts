// Static demo deploy for vitrine.phall.io: serves the built front end from Workers Static Assets
// (free plan, no D1/R2/Worker backend). The app detects that /api/v1 is absent and runs entirely in
// the browser (demo transport), so this Worker only adds routing fallbacks and security headers.
interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> };
  /**
   * Feature flag for browser-local publishing in the static demo. Off unless explicitly
   * "1"/"true"/"yes" (wrangler.jsonc sets "false"); demo writes always stay in localStorage.
   */
  DEMO_PUBLISH?: string;
}

export const demoPublishEnabled = (env: { DEMO_PUBLISH?: string }): boolean =>
  /^(1|true|yes)$/i.test((env.DEMO_PUBLISH ?? "").trim());

const SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";
const CONTENT_CSP = `sandbox ${SANDBOX}`;
const APP_CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "frame-src 'self' blob:",
  // blob: lets the app read pages published in-browser to hand them to the sandboxed demo frame.
  "connect-src 'self' blob:",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

const STATIC_FILES = new Set(["/landing.js", "/landing.css", "/llms.txt", "/app/main.js", "/app/app.css", "/favicon.svg"]);

const text = (status: number, body: string, type = "text/plain; charset=utf-8") =>
  new Response(body, { status, headers: { "Content-Type": type, "X-Content-Type-Options": "nosniff" } });

async function asset(env: Env, path: string, req: Request): Promise<Response | null> {
  const url = new URL(path, req.url);
  const res = await env.ASSETS.fetch(new Request(url, { method: "GET" }));
  if (!res.ok) return null;
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(req.method === "HEAD" ? null : res.body, { status: 200, headers });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method !== "GET" && req.method !== "HEAD") return text(405, "method not allowed");
    const url = new URL(req.url);
    const path = url.pathname;

    // Health probe: answer JSON (instead of a 404 that logs a console error) so the app switches
    // cleanly into browser demo mode. `ok:false` tells the client there is no live API here;
    // `publish` is the demo's write flag (off by default, read-only demo).
    if (path === "/api/v1/health") {
      const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
      return new Response(
        req.method === "HEAD"
          ? null
          : JSON.stringify({ ok: false, demo: true, publish: demoPublishEnabled(env) }),
        { status: 200, headers },
      );
    }

    // Demo artifacts: static, sandboxed opaque origin, same isolation headers as /a/.
    if (path.startsWith("/demo/")) {
      let p = path;
      if (p.endsWith("/")) p += "index.html";
      if (!/\.[a-z0-9]+$/i.test(p)) p += "/index.html";
      const res = await asset(env, p, req);
      if (!res) return text(404, "not found");
      const headers = new Headers(res.headers);
      headers.set("Content-Security-Policy", CONTENT_CSP);
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Cross-Origin-Resource-Policy", "cross-origin");
      headers.set("Cache-Control", "public, max-age=300");
      return new Response(req.method === "HEAD" ? null : res.body, { status: 200, headers });
    }

    // Built assets, including the Blood module. Extension paths are files; SPA routes are not.
    if (STATIC_FILES.has(path) || path === "/favicon.ico" || /\.[a-z0-9]+$/i.test(path)) {
      const res = await asset(env, path === "/favicon.ico" ? "/favicon.svg" : path, req);
      if (!res) return text(404, "not found");
      return res;
    }

    const isAppRoute =
      path === "/" ||
      path === "/app" ||
      path.startsWith("/app/") ||
      path === "/explore" ||
      path === "/login" ||
      path === "/publish" ||
      path.startsWith("/v/");

    if (isAppRoute) {
      const res = await asset(env, path === "/" ? "/index.html" : "/app/index.html", req);
      if (!res) return text(500, "app shell missing");
      const headers = new Headers(res.headers);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Content-Security-Policy", APP_CSP);
      headers.set("X-Frame-Options", "DENY");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("Cache-Control", "no-store");
      return new Response(req.method === "HEAD" ? null : res.body, { status: 200, headers });
    }

    return text(404, "not found");
  },
};
