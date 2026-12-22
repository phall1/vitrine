// The person's side of agent access: /connect. Shows who is asking and what they would get, takes the
// answer, and lists connected agents. Rendered here rather than by the swappable front end because the
// decision must not depend on it.
//
// Only a person can answer: the credential must be one a browser or identity proxy attaches (`ambient`),
// so no bearer token, an agent's least of all, can approve an agent. Every POST must come from a page on
// this origin, which a forged page can't fake and a sandboxed artifact (Origin: null) can't either.
import { Hono, type Context } from "hono";
import { AGENT_TOKEN_DAYS, type Grant, decideGrant, grantByUserCode, listAgents, listWaiting, networksOf, normalizeUserCode, rateLimit, requestCode, revokeAgent, withdrawGrant } from "./agents";
import { assertSameOrigin, authMiddleware } from "./auth";
import { appOrigin } from "./content";
import type { AppEnv, Principal } from "./env";
import { isLoopbackRedirect, openClient, redirectRegistered, requesterIp, resourceAllowed, usableRedirect } from "./oauth";
import { html, page } from "./page";
import { ApiError } from "./util";

export const connect = new Hono<AppEnv>();
// Only as a page someone opened. A hosted page could otherwise load these addresses as images, frames or
// prefetches and use up the viewer's rate limits.
connect.use("*", async (c, next) => {
  const dest = c.req.header("sec-fetch-dest");
  const prefetch = c.req.header("sec-purpose")?.includes("prefetch");
  if (prefetch || (dest && dest !== "document")) throw new ApiError(403, "forbidden", "open this page in a browser tab");
  await next();
});
connect.use("*", authMiddleware);

const person = (c: Context<AppEnv>): Principal | null => {
  const auth = c.get("auth");
  return auth?.ambient ? auth : null;
};

/** Where to come back to after signing in: only ever a page under /connect on this server. */
export function connectPath(raw: unknown, origin: string): string | null {
  if (typeof raw !== "string" || !URL.canParse(raw, origin)) return null;
  const u = new URL(raw, origin);
  return u.origin === origin && /^\/connect(\/authorize)?$/.test(u.pathname) ? u.pathname + u.search : null;
}

function signInPage(c: Context<AppEnv>): Response {
  const url = new URL(c.req.url);
  // A link clicked on another site arrives without the SameSite=Strict session cookie. Loading the same
  // address again from here brings it, and is no longer cross-site, so this happens once.
  if (c.req.header("sec-fetch-site") === "cross-site") {
    if (url.searchParams.has("again")) {
      // Still cross-site: a tab a sandboxed page opened, which can never sign in.
      return page("Open in a new tab", html`<h1>Open this in a new tab</h1><p>This tab was opened by a hosted page, so you can't approve anything here. Copy the address into a new tab.</p>`, { status: 401 });
    }
    url.searchParams.set("again", "1");
    const next = url.pathname + url.search;
    return page("One moment", html`<p>One moment. <a href="${next}">Continue</a> if nothing happens.</p>`, { next });
  }
  return page(
    "Sign in",
    html`<h1>Sign in to connect an agent</h1>
<p>An agent wants to use this vitrine as you. Sign in to see what it is asking for.</p>
<form method="post" action="/login">
<input type="hidden" name="next" value="${url.pathname + url.search}">
<label for="token">Your vitrine token</label>
<input id="token" type="password" name="token" autocomplete="off" required autofocus>
<div class="actions"><button class="primary">Sign in</button></div>
</form>`,
    { status: 401 },
  );
}

const messagePage = (title: string, text: string, status = 200) =>
  page(title, html`<h1>${title}</h1><p>${text}</p><p><a href="/connect">Connected agents</a></p>`, { status });

// ---- the question ----

function whereFrom(c: Context<AppEnv>, g: Grant) {
  if (!g.requester) return null;
  const [ip, country] = JSON.parse(g.requester) as [string, string | null];
  const mine = requesterIp(c);
  const same = mine !== undefined && networksOf(mine).network === networksOf(ip).network;
  return html`<dt>Asked from</dt><dd>${ip}${country ? ` (${country})` : ""}, ${same ? "the same network as you" : html`<strong>a different network from yours</strong>`}</dd>`;
}

function howToCheck(g: Grant) {
  if (g.kind === "device") {
    return html`<div class="card"><p class="muted">Your agent should be showing you this same code:</p><p class="code">${g.user_code}</p>
<p>If it isn't, or you didn't ask an agent to do this, choose Decline.</p></div>`;
  }
  const to = new URL(g.redirect_uri!);
  return html`<div class="card warn"><p class="muted">If you allow this, access goes to:</p><p><strong>${to.host}</strong>${isLoopbackRedirect(to) ? " (an app on this computer)" : ""}</p>
<p>If you didn't just start this from your agent, choose Decline.</p></div>`;
}

const questionPage = (c: Context<AppEnv>, me: Principal, g: Grant) =>
  page(
    "Allow an agent",
    html`<h1>Let “${g.client_name}” use vitrine as you?</h1>
${howToCheck(g)}
<div class="card"><dl>
<dt>Agent</dt><dd>${g.client_name} <span class="muted">(the name it gave itself)</span></dd>
${whereFrom(c, g)}
<dt>You are</dt><dd>${me.principal}</dd>
</dl></div>
<p><strong>It will be able to</strong> publish pages as you, and read, change, share and delete every page you own, including private ones.</p>
<p><strong>It won't be able to</strong> create tokens, connect other agents, or use admin rights.</p>
<p class="muted">Access ends after ${AGENT_TOKEN_DAYS} days, or when you disconnect it on this site.</p>
<form method="post" action="/connect/decide">
<input type="hidden" name="id" value="${g.id}">
<label class="check"><input type="checkbox" name="sure" value="yes" required> ${g.kind === "device" ? "My agent is showing me this code" : "I just started this from my agent"}</label>
<div class="actions"><button class="primary" name="answer" value="allow">Allow</button><button name="answer" value="decline" formnovalidate>Decline</button></div>
</form>`,
  );

const day = (iso: string) => iso.slice(0, 10);

async function agentsPage(c: Context<AppEnv>, me: Principal, note?: string) {
  const [agents, waiting] = await Promise.all([listAgents(c.env, me.principal), listWaiting(c.env, me.principal)]);
  const rows = [
    ...waiting.map((g) => ({ id: g.id, name: g.client_name, detail: "allowed, hasn't collected its access yet" })),
    ...agents.map((a) => ({ id: a.id, name: a.name, detail: `connected ${day(a.created_at)}, ends ${day(a.expires_at)}` })),
  ];
  return page(
    "Connect an agent",
    html`<h1>Connect an agent</h1>
${note ? html`<div class="card warn" role="alert">${note}</div>` : null}
<form method="get" action="/connect">
<label for="code">Code your agent is showing</label>
<input id="code" type="text" name="code" placeholder="BCDF-GHJK" autocomplete="off" autocapitalize="characters" spellcheck="false" required>
<div class="actions"><button class="primary">Continue</button></div>
</form>
<h2>Connected agents</h2>
${
  rows.length
    ? rows.map(
        (r) => html`<form class="row" method="post" action="/connect/revoke"><div>${r.name}<br><span class="muted">${r.detail}</span></div>
<button name="id" value="${r.id}">Disconnect</button></form>`,
      )
    : html`<p class="muted">None yet.</p>`
}
<p class="muted">Signed in as ${me.principal}. <a href="/app/">Open your collection</a></p>`,
    { status: note ? 404 : 200 },
  );
}

connect.get("/", async (c) => {
  const me = person(c);
  if (!me) return signInPage(c);
  const raw = c.req.query("code");
  if (!raw) return agentsPage(c, me);
  await rateLimit(c.env, `lookup/${me.principal}`, 30, 600);
  const code = normalizeUserCode(raw);
  const grant = code ? await grantByUserCode(c.env, code) : null;
  return grant ? questionPage(c, me, grant) : agentsPage(c, me, "That code doesn't match a waiting request. It may have expired or already been answered. Ask your agent for a new one.");
});

// ---- OAuth authorization endpoint (MCP clients send the person here) ----

const callback = (origin: string, uri: string, params: Record<string, string | null>): string => {
  const u = new URL(uri);
  for (const [k, v] of Object.entries({ ...params, iss: origin })) if (v !== null) u.searchParams.set(k, v);
  return u.href;
};

/** The first problem with an authorization request whose client and redirect_uri are already good. */
function authorizeProblem(origin: string, q: (name: string) => string | null): [error: string, description: string] | null {
  if (q("response_type") !== "code") return ["unsupported_response_type", "response_type must be code"];
  if (q("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(q("code_challenge") ?? "")) return ["invalid_request", "PKCE with S256 is required"];
  if (!resourceAllowed(origin, q("resource"))) return ["invalid_target", "resource must be this server"];
  if ((q("state") ?? "").length > 2000) return ["invalid_request", "state is too long"];
  return null;
}

connect.get("/authorize", async (c) => {
  const me = person(c);
  if (!me) return signInPage(c);
  const origin = appOrigin(c);
  const q = (name: string) => c.req.query(name) ?? null;
  const [client_id, redirect_uri] = [q("client_id"), q("redirect_uri")];
  const client = await openClient(c.env, client_id);
  // Never send anyone to an address the client didn't register.
  if (!client_id || !client || !redirect_uri || !redirectRegistered(client, redirect_uri) || !usableRedirect(c, redirect_uri)) {
    return messagePage("That link isn't valid", "The app that sent you here isn't registered with this vitrine, or gave a different return address. Start again from your agent.", 400);
  }
  const problem = authorizeProblem(origin, q);
  if (problem) {
    // Anyone can register an address, so going there takes a click: otherwise this is an open redirect.
    const back = callback(origin, redirect_uri, { error: problem[0], error_description: problem[1], state: q("state") });
    return page("Can't connect", html`<h1>Can't connect “${client.name}”</h1><p>It sent a request this vitrine can't accept: ${problem[1]}.</p><p><a href="${back}">Go back to ${new URL(redirect_uri).host}</a></p>`, { status: 400 });
  }
  await rateLimit(c.env, `authorize/${me.principal}`, 30, 600);
  const grant = await requestCode(c.env, {
    client_id,
    client_name: client.name,
    redirect_uri,
    code_challenge: q("code_challenge")!,
    state: q("state"),
    principal: me.principal,
  });
  return questionPage(c, me, grant);
});

// ---- answers ----

/** The signed-in person behind a form on this site, and the form; everyone else is refused. */
async function answered(c: Context<AppEnv>): Promise<{ me: Principal; form: FormData } | Response> {
  assertSameOrigin(c);
  const me = person(c);
  if (me) {
    const form = await c.req.formData().catch(() => null);
    return form ? { me, form } : messagePage("Nothing changed", "That form couldn't be read. Go back and try again.", 400);
  }
  return messagePage("Sign in first", "Only a person signed in to this site in a browser can do that.", 403);
}

connect.post("/decide", async (c) => {
  const r = await answered(c);
  if (r instanceof Response) return r;
  const answer = r.form.get("answer");
  if (answer !== "allow" && answer !== "decline") return messagePage("Nothing changed", "Choose Allow or Decline.", 400);
  // The page asks for this too. It takes a second, separate click, so one click someone was tricked into can't allow anything.
  if (answer === "allow" && r.form.get("sure") !== "yes") return messagePage("Nothing changed", "Tick the box above Allow first, if it's true.", 400);
  const decided = await decideGrant(c.env, String(r.form.get("id")), { principal: r.me.principal, parent: r.me.parent ?? null }, answer === "allow");
  if (!decided) return messagePage("Too late", "That request expired or was already answered. Ask your agent to start again.", 410);
  const { grant, code } = decided;
  const title = code || answer === "allow" ? "Connected" : "Declined";
  if (grant.kind === "device") {
    return messagePage(title, answer === "allow" ? `“${grant.client_name}” can now use vitrine as you. You can close this page.` : `“${grant.client_name}” got no access. You can close this page.`);
  }
  const next = callback(appOrigin(c), grant.redirect_uri!, { code, error: code ? null : "access_denied", state: grant.state });
  return page(title, html`<h1>${title}</h1><p>Returning you to “${grant.client_name}”. <a href="${next}">Continue</a> if nothing happens.</p>`, { next });
});

connect.post("/revoke", async (c) => {
  const r = await answered(c);
  if (r instanceof Response) return r;
  const id = String(r.form.get("id"));
  await (id.startsWith("grt_") ? withdrawGrant : revokeAgent)(c.env, id, r.me.principal);
  return c.redirect("/connect", 303);
});
