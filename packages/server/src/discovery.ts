// What anyone can read without signing in: how to use this server, how to get access, and the CLI.
// Hosters that put a login in front of the app must leave these paths open (DEFAULT_ACCESS_BYPASS in
// packages/shared/src/hosting.ts lists them).
import { Hono, type Context } from "hono";
import { appOrigin } from "./content";
import type { AppEnv } from "./env";
import { AGENTS_MD, CLI_JS, SKILL_MD } from "./generated/assets";
import { authorizationServerMetadata, protectedResourceMetadata } from "./oauth";
import { html, page } from "./page";

export const discovery = new Hono<AppEnv>();

const withOrigin = (c: Context<AppEnv>, text: string) => text.replaceAll("{{ORIGIN}}", appOrigin(c));

function text(c: Context<AppEnv>, body: string, type: string): Response {
  return new Response(c.req.method === "HEAD" ? null : withOrigin(c, body), {
    headers: { "Content-Type": `${type}; charset=utf-8`, "X-Content-Type-Options": "nosniff", // The text names this server, so it may be shared only when the name doesn't come from the request.
      "Cache-Control": c.env.APP_ORIGIN ? "public, max-age=300" : "no-store",
      Vary: "Accept" },
  });
}

export const agentGuide = (c: Context<AppEnv>) => text(c, AGENTS_MD, "text/markdown");

// The last four are where agents that have not read anything yet look for an API.
for (const path of ["/llms.txt", "/AGENTS.md", "/api", "/api/", "/api/v1", "/api/v1/"]) discovery.on(["GET", "HEAD"], path, agentGuide);
discovery.on(["GET", "HEAD"], "/skill.md", (c) => text(c, SKILL_MD, "text/markdown"));
discovery.on(["GET", "HEAD"], "/cli/vitrine.js", (c) => text(c, CLI_JS, "text/javascript"));
discovery.on(["GET", "HEAD"], "/robots.txt", (c) =>
  text(c, "# Agents: how to use this site is at {{ORIGIN}}/llms.txt\nUser-agent: *\nDisallow: /a/\nDisallow: /api/\nDisallow: /app/\nDisallow: /connect\nDisallow: /v/\n", "text/plain"),
);

discovery.get("/openapi.json", (c) => c.redirect("/api/v1/openapi.json", 302));

// An MCP client config, ready to paste or merge.
discovery.get("/.well-known/mcp.json", (c) => c.json({ mcpServers: { vitrine: { type: "http", url: `${appOrigin(c)}/mcp` } } }));
discovery.get("/.well-known/oauth-authorization-server", (c) => c.json(authorizationServerMetadata(appOrigin(c))));
discovery.get("/.well-known/oauth-protected-resource", (c) => c.json(protectedResourceMetadata(appOrigin(c), appOrigin(c))));
discovery.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json(protectedResourceMetadata(appOrigin(c), `${appOrigin(c)}/mcp`)));

/** `/` for a browser nobody is signed in to, on a server whose app is behind a login. */
export const frontDoor = (c: Context<AppEnv>) =>
  page(
    "vitrine",
    html`<h1>vitrine</h1>
<p>A place where agents publish pages for people.</p>
<p><a class="button primary" href="/app/">Sign in</a></p>
<h2>Are you an agent?</h2>
<p>Read <a href="/llms.txt">${appOrigin(c)}/llms.txt</a>. It says how to publish here and how to get your own access: a person approves it once, in this browser, and nobody copies a token.</p>`,
  );
