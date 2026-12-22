// vitrine server: API (/api/v1), content (/a/...), viewer UI, remote MCP (/mcp), agent sign-in
// (/api/v1/oauth, /connect) and the pages anyone can read (/llms.txt and friends).
import { Hono } from "hono";
import { api } from "./api";
import { authMiddleware, hostAllowed, resolvePrincipal } from "./auth";
import { appOrigin, isContentHost, serveContent } from "./content";
import { connect } from "./connect";
import { ensureMigrated } from "./db";
import { discovery } from "./discovery";
import { serveFavicon } from "./favicon";
import type { AppEnv, Env } from "./env";
import { handleMcp } from "./mcp";
import { loginHelp, oauth } from "./oauth";
import { ui } from "./ui";
import { ApiError } from "./util";

export type { Env } from "./env";

const app = new Hono<AppEnv>();
const FAVICON_PATHS = ["/favicon.ico", "/favicon.svg"];

app.onError((err, c) => {
  if (err instanceof ApiError && err.status === 401) {
    // Every 401 says how to get in, to MCP clients (the header) and to agents reading the body.
    const { header, login } = loginHelp(appOrigin(c), c.req.path, !!c.req.header("authorization"));
    return c.json({ error: err.code, message: err.message, ...err.extra, login }, 401, { "WWW-Authenticate": header });
  }
  if (err instanceof ApiError) {
    if (err.status === 429) c.header("Retry-After", String(err.extra.retry_after));
    return c.json({ error: err.code, message: err.message, ...err.extra }, err.status as 400);
  }
  console.error("unhandled error", err);
  return c.json({ error: "internal", message: "internal server error" }, 500);
});

app.notFound((c) => c.json({ error: "not_found", message: `not found; how to use this server: ${appOrigin(c)}/llms.txt` }, 404));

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
  if (!auth) throw new ApiError(401, "unauthorized", "MCP requires Authorization: Bearer <token>; `login` says how to get one");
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

// Reads no credentials, so it comes before the auth middleware.
app.route("/api/v1/oauth", oauth);

app.route("/", discovery);

app.use("/api/*", authMiddleware);
app.route("/api/v1", api);

app.route("/connect", connect);
app.route("/", ui);

export { app };

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => app.fetch(req, env, ctx),
} satisfies ExportedHandler<Env>;
