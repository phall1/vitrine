// vitrine server: API (/api/v1), content (/a/...), viewer UI, remote MCP (/mcp).
import { Hono } from "hono";
import { api } from "./api";
import { authMiddleware, hostAllowed, resolvePrincipal } from "./auth";
import { isContentHost, serveContent } from "./content";
import { ensureMigrated } from "./db";
import { serveFavicon } from "./favicon";
import type { AppEnv, Env } from "./env";
import { handleMcp } from "./mcp";
import { ui } from "./ui";
import { ApiError } from "./util";

export type { Env } from "./env";

const app = new Hono<AppEnv>();
const FAVICON_PATHS = ["/favicon.ico", "/favicon.svg"];

app.onError((err, c) => {
  if (err instanceof ApiError) {
    return c.json({ error: err.code, message: err.message, ...err.extra }, err.status as 400);
  }
  console.error("unhandled error", err);
  return c.json({ error: "internal", message: "internal server error" }, 500);
});

app.notFound((c) => c.json({ error: "not_found", message: "not found" }, 404));

app.use("*", async (c, next) => {
  // Host allowlist first: a rebound DNS name or a spoofed Host never reaches auth or content.
  if (!hostAllowed(c.env, new URL(c.req.url))) {
    return c.json({ error: "misdirected", message: "this server does not serve that host" }, 421);
  }
  await ensureMigrated(c.env.DB);
  // The content origin serves artifact files and nothing else: no API, no UI, no auth.
  if (isContentHost(c) && !c.req.path.startsWith("/a/") && !FAVICON_PATHS.includes(c.req.path)) {
    return c.text("not found", 404);
  }
  await next();
});

// Both origins: the vitrine mark (raw artifacts otherwise log a /favicon.ico 404).
for (const p of FAVICON_PATHS) app.on(["GET", "HEAD"], p, serveFavicon);

// Content: never reads credentials; private artifacts need a signed version segment.
app.on(["GET", "HEAD"], "/a/*", serveContent);

// Remote MCP: bearer only (no ambient cookie/Tailscale credentials), stateless streamable HTTP.
app.all("/mcp", async (c) => {
  const auth = await resolvePrincipal(c, { bearerOnly: true });
  if (!auth) {
    return c.json({ error: "unauthorized", message: "MCP requires Authorization: Bearer vt_<token>" }, 401, {
      "WWW-Authenticate": 'Bearer realm="vitrine"',
    });
  }
  const origin = new URL(c.req.url).origin;
  const authorization = c.req.header("authorization")!;
  const call = (method: string, path: string, body?: unknown) =>
    Promise.resolve(
      app.fetch(
        new Request(origin + path, {
          method,
          headers: body === undefined ? { authorization } : { authorization, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        c.env,
        c.executionCtx,
      ),
    );
  return handleMcp(c.req.raw, call);
});

app.use("/api/*", authMiddleware);
app.route("/api/v1", api);

app.route("/", ui);

export { app };

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => app.fetch(req, env, ctx),
} satisfies ExportedHandler<Env>;
