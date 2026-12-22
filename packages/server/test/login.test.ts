// How an agent that knows only the server's address gets in: discover → ask → a person approves →
// publish → read back. Runs against the real Worker behind a stand-in for Cloudflare Access that applies
// the Access rules the hosters deploy, so a path missing from those rules fails here.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { vitrineAccessApps } from "../../shared/src/hosting";
import { cleanName, networksOf, normalizeUserCode } from "../src/agents";
import { connectPath } from "../src/connect";
import { parseRedirectUri, redirectRegistered, redirectsHere } from "../src/oauth";
import { type Server, freePort, startServer } from "./harness";

const OWNER = "owner@example.com";
const OTHER = "other@example.com";
const BOOT = "vt_boot_" + crypto.randomUUID().replace(/-/g, "");
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** Cloudflare Access in front of `worker`: a login on the allow app's paths, everything else passed on. */
function accessGate(port: number, worker: Server) {
  const { allow, bypass } = vitrineAccessApps({ hostname: "h", emails: [OWNER] });
  const covers = (uri: string, path: string) => {
    const pattern = uri.slice(1);
    return pattern.endsWith("/*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern || path.startsWith(`${pattern}/`);
  };
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const person = /access=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
      const open = bypass!.destinations!.some((d) => covers(d.uri, url.pathname));
      const gated = allow.destinations!.some((d) => covers(d.uri, url.pathname));
      if (gated && !open && !person) return Response.redirect("https://team.invalid/cdn-cgi/access/login", 302);
      const headers = new Headers(req.headers);
      headers.delete("x-access-email");
      if (person) headers.set("x-access-email", person);
      headers.set("host", url.host);
      headers.set("accept-encoding", "identity");
      return fetch(worker.url + url.pathname + url.search, { method: req.method, headers, body: await req.arrayBuffer(), redirect: "manual" });
    },
  });
}

let worker: Server;
let gate: ReturnType<typeof accessGate>;
let origin = "";

beforeAll(async () => {
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  worker = await startServer({
    BOOTSTRAP_TOKEN: BOOT,
    APP_ORIGIN: origin,
    ADMINS: OWNER,
    ACCESS_TEAM_DOMAIN: "team.invalid",
    ACCESS_AUD: "aud",
    TRUST_IDENTITY_HEADER: "x-access-email",
  });
  gate = accessGate(port, worker);
}, 60_000);

afterAll(async () => {
  await gate?.stop(true);
  await worker?.stop();
});

type Init = { headers?: Record<string, string>; form?: Record<string, string>; json?: unknown; method?: string };
async function http(path: string, init: Init = {}) {
  const body = init.form ? new URLSearchParams(init.form) : init.json === undefined ? undefined : JSON.stringify(init.json);
  const headers = { ...(init.json === undefined ? {} : { "content-type": "application/json" }), ...init.headers };
  const res = await fetch(new URL(path, origin), { method: init.method ?? (body ? "POST" : "GET"), headers, body, redirect: "manual" });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

/** A person's browser: signed in, asks for HTML, and sends its page's Origin with forms. */
const browser = (who = OWNER) => {
  const headers = { cookie: `access=${who}`, accept: "text/html" };
  return {
    get: (path: string) => http(path, { headers }),
    post: (path: string, form: Record<string, string>, from = origin) => http(path, { headers: { ...headers, origin: from }, form }),
  };
};
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const ask = (name = "Test agent", headers?: Record<string, string>) => http("/api/v1/oauth/device", { form: { client_name: name }, headers });
const collect = (device_code: string) => http("/api/v1/oauth/token", { form: { grant_type: DEVICE_GRANT, device_code } });
const grantId = (html: string) => /name="id" value="(grt_[^"]+)"/.exec(html)![1];

let networks = 0;
/** Each call asks from a new network, so tests don't share a rate limit. */
async function connected(who = OWNER, name = "Test agent"): Promise<string> {
  const { json } = await ask(name, { "cf-connecting-ip": `198.51.100.${++networks}` });
  const question = await browser(who).get(json.verification_uri_complete);
  expect((await browser(who).post("/connect/decide", { id: grantId(question.text), answer: "allow", sure: "yes" })).status).toBe(200);
  return (await collect(json.device_code)).json.access_token;
}

describe("from only the address", () => {
  test("an agent reads how, asks, is approved once, publishes and reads back", async () => {
    // 1. Nothing but the hostname.
    const front = await http("/");
    expect(front.status).toBe(200);
    const urls = [...front.text.matchAll(/https?:\/\/[^\s'`)]+/g)].map((m) => m[0]);
    const deviceUrl = urls.find((u) => u.endsWith("/oauth/device"))!;
    const tokenUrl = urls.find((u) => u.endsWith("/oauth/token"))!;
    const publishUrl = urls.find((u) => u.endsWith("/artifacts"))!;
    // 2. Ask; nothing happens until a person says yes.
    const asked = await http(deviceUrl, { form: { client_name: "Claude Code on test-mac" } });
    expect(asked.json).toMatchObject({ expires_in: 600, interval: 5, verification_uri: `${origin}/connect` });
    expect((await collect(asked.json.device_code)).json).toMatchObject({ error: "authorization_pending" });
    expect((await collect(asked.json.device_code)).json).toMatchObject({ error: "slow_down" });
    // 3. The person opens the link: signed out they get the login, signed in they see who is asking for what.
    expect((await http(asked.json.verification_uri_complete)).status).toBe(302);
    const question = await browser().get(asked.json.verification_uri_complete);
    for (const shown of ["Claude Code on test-mac", asked.json.user_code, OWNER, "delete every page you own", "create tokens"]) expect(question.text).toContain(shown);
    const done = await browser().post("/connect/decide", { id: grantId(question.text), answer: "allow", sure: "yes" });
    expect(done.text).toContain("Connected");
    // 4. The agent collects its token, publishes, and reads back what it published.
    const got = await http(tokenUrl, { form: { grant_type: DEVICE_GRANT, device_code: asked.json.device_code } });
    expect(got.json).toMatchObject({ token_type: "Bearer", principal: OWNER, name: "Claude Code on test-mac" });
    const auth = bearer(got.json.access_token);
    const page = "<!doctype html><title>Proof</title><h1>It works</h1>";
    const published = await http(publishUrl, { headers: auth, json: { title: "Proof", files: [{ path: "index.html", content: page }] } });
    expect(published.status).toBe(201);
    const { id } = published.json.artifact;
    expect((await http(`/api/v1/artifacts/${id}/files/index.html`, { headers: auth })).text).toBe(page);
    // 5. The link works for the person: it belongs to them, and is private to them.
    expect(published.json.urls.viewer).toBe(`${origin}/v/${id}`);
    expect((await browser().get(published.json.urls.viewer)).status).toBe(200);
    expect((await browser(OTHER).get(published.json.urls.viewer)).status).toBe(404);
  });

  test("the CLI from the site: install, login in two steps, publish", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vitrine-cli-"));
    try {
      const js = await http("/cli/vitrine.js");
      expect(js.headers.get("content-type")).toContain("javascript");
      writeFileSync(join(dir, "vitrine.js"), js.text);
      writeFileSync(join(dir, "page.html"), "<!doctype html><title>From the CLI</title><h1>cli</h1>");
      const cli = async (...args: string[]) => {
        const p = Bun.spawn([process.execPath, join(dir, "vitrine.js"), ...args, "--json"], { cwd: dir, env: { HOME: dir, PATH: "" }, stdout: "pipe", stderr: "pipe" });
        return { json: JSON.parse(await new Response(p.stdout).text()), code: await p.exited };
      };
      const none = await cli("publish", "page.html");
      expect(none).toMatchObject({ code: 4, json: { message: expect.stringContaining("vitrine login --start") } });
      const started = await cli("login", "--start", "--name", "CLI test"); // no --url: this copy knows its server
      expect(started.json.next).toBe("vitrine login --finish");
      const question = await browser().get(started.json.link);
      expect(question.text).toContain("CLI test");
      await browser().post("/connect/decide", { id: grantId(question.text), answer: "allow", sure: "yes" });
      expect(await cli("login", "--finish")).toMatchObject({ code: 0, json: { principal: OWNER, url: origin } });
      expect(await cli("publish", "page.html")).toMatchObject({ code: 0, json: { artifact: { title: "From the CLI", owner: OWNER } } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an MCP client gets in by itself: 401 → metadata → register → approve → tools", async () => {
    const redirect = "http://localhost:43117/callback";
    const saved: { client?: any; tokens?: any; verifier?: string; url?: URL } = {};
    const provider: OAuthClientProvider = {
      redirectUrl: redirect,
      clientMetadata: { client_name: "SDK client", redirect_uris: [redirect] },
      state: () => "st&te",
      clientInformation: () => saved.client,
      saveClientInformation: (v) => void (saved.client = v),
      tokens: () => saved.tokens,
      saveTokens: (v) => void (saved.tokens = v),
      redirectToAuthorization: (u) => void (saved.url = u),
      saveCodeVerifier: (v) => void (saved.verifier = v),
      codeVerifier: () => saved.verifier!,
    };
    const transport = () => new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: provider });
    const first = transport();
    await expect(new Client({ name: "t", version: "0" }).connect(first)).rejects.toThrow(UnauthorizedError);
    expect((await http(saved.url!.href)).status).toBe(302); // the approval page needs a login
    const question = await browser().get(saved.url!.href);
    expect(question.text).toContain("SDK client");
    expect(question.text).toContain("localhost:43117");
    const id = grantId(question.text);
    // Only the person who was asked can answer.
    expect((await browser(OTHER).post("/connect/decide", { id, answer: "allow", sure: "yes" })).status).toBe(410);
    const done = await browser().post("/connect/decide", { id, answer: "allow", sure: "yes" });
    const next = new URL(/http-equiv="refresh" content="0;url=([^"]+)"/.exec(done.text)![1].replaceAll("&amp;", "&"));
    expect(next.origin + next.pathname).toBe(redirect);
    expect(next.searchParams.get("state")).toBe("st&te");
    expect(next.searchParams.get("iss")).toBe(origin);
    await first.finishAuth(next.searchParams.get("code")!);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(transport());
    const out: any = await client.callTool({ name: "publish", arguments: { title: "MCP", files: [{ path: "index.html", content: "<h1>m</h1>" }] } });
    expect(JSON.parse(out.content[0].text).artifact.owner).toBe(OWNER);
    await client.close();
    // The code was good for one token.
    const replay = { grant_type: "authorization_code", code: next.searchParams.get("code")!, code_verifier: saved.verifier!, client_id: saved.client.client_id };
    expect((await http("/api/v1/oauth/token", { form: replay })).json.error).toBe("invalid_grant");
  });
});

describe("what is readable without a login", () => {
  test("instructions are; the app and the approval page are not", async () => {
    for (const p of ["/", "/llms.txt", "/AGENTS.md", "/api", "/api/v1", "/skill.md", "/robots.txt", "/cli/vitrine.js", "/.well-known/mcp.json", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"]) {
      const r = await http(p);
      expect({ p, status: r.status }).toEqual({ p, status: 200 });
      expect(r.text).not.toContain("{{");
      expect(r.text.includes(origin) || p === "/skill.md").toBe(true);
    }
    for (const p of ["/app", "/app/", "/app/explore", "/v/x", "/connect", "/connect?code=BCDF-GHJK", "/connect/authorize", "/login", "/publish", "/explore"]) {
      expect({ p, status: (await http(p)).status }).toEqual({ p, status: 302 });
    }
    expect((await http("/docs")).json.message).toContain(`${origin}/llms.txt`);
  });

  test("/ for a browser: a readable page when signed out, the app when signed in", async () => {
    const out = await http("/", { headers: { accept: "text/html" } });
    expect(out.text).toContain(`${origin}/llms.txt`);
    expect(out.text).toContain('href="/app/"');
    expect(out.text).not.toContain("main.js");
    expect((await browser().get("/")).text).toContain("/app/main.js");
  });

  test("every 401 says how to get in", async () => {
    const cases: [string, Init, string][] = [
      ["/api/v1/artifacts", {}, `${origin}/.well-known/oauth-protected-resource"`],
      ["/api/v1/artifacts", { headers: bearer("vta_wrong") }, 'error="invalid_token"'],
      ["/api/v1/artifacts", { headers: bearer("vt_wrong") }, 'error="invalid_token"'],
      ["/mcp", { json: {} }, `${origin}/.well-known/oauth-protected-resource/mcp"`],
    ];
    for (const [path, init, challenge] of cases) {
      const r = await http(path, init);
      expect(r.status).toBe(401);
      expect(r.json.login).toMatchObject({ request: `${origin}/api/v1/oauth/device`, docs: `${origin}/llms.txt` });
      expect(r.headers.get("www-authenticate")).toContain(challenge);
    }
  });
});

describe("only a person on this site can approve", () => {
  test("forged, cross-site, sandboxed and token requests change nothing", async () => {
    const { json } = await ask("Victim", { "cf-connecting-ip": "203.0.113.1" });
    const id = grantId((await browser().get(json.verification_uri_complete)).text);
    const form = { id, answer: "allow", sure: "yes" };
    const cookie = { cookie: `access=${OWNER}` };
    const token = await connected();
    const attempts: Record<string, Init> = {
      "another site": { headers: { ...cookie, origin: "https://evil.example" } },
      "a sandboxed artifact": { headers: { ...cookie, origin: "null" } },
      "no origin": { headers: cookie },
      "cross-site without origin": { headers: { ...cookie, "sec-fetch-site": "cross-site" } },
      "an agent token": { headers: { ...bearer(token), origin } },
      "the bootstrap token": { headers: { ...bearer(BOOT), origin } },
      "an agent token as a session cookie": { headers: { cookie: `vitrine_token=${token}`, origin } },
      "nobody": { headers: { origin } },
    };
    for (const [who, init] of Object.entries(attempts)) {
      for (const base of [origin, worker.url]) {
        // Straight at the Worker too: it must not rely on Access for this.
        const r = await http(`${base}/connect/decide`, { ...init, form });
        expect({ who, refused: r.status >= 300 && r.status !== 410 }).toEqual({ who, refused: true });
      }
    }
    expect((await collect(json.device_code)).json.error).toBe("authorization_pending");
    const framed = await browser().get("/connect");
    expect(framed.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(framed.headers.get("x-frame-options")).toBe("DENY");
  });

  test("an answer counts once; declining gives nothing; a code works once", async () => {
    const { json } = await ask("Twice", { "cf-connecting-ip": "203.0.113.2" });
    const id = grantId((await browser().get(json.verification_uri_complete)).text);
    expect((await browser().post("/connect/decide", { id, answer: "decline" })).text).toContain("Declined");
    expect((await browser().post("/connect/decide", { id, answer: "allow", sure: "yes" })).status).toBe(410);
    expect((await collect(json.device_code)).json.error).toBe("access_denied");
    expect((await browser().get(json.verification_uri_complete)).status).toBe(404);

    const again = (await ask("Race", { "cf-connecting-ip": "203.0.113.2" })).json;
    await browser().post("/connect/decide", { id: grantId((await browser().get(again.verification_uri_complete)).text), answer: "allow", sure: "yes" });
    const results = await Promise.all(Array.from({ length: 5 }, () => collect(again.device_code)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  test("a request expires", async () => {
    const { json } = await ask("Late", { "cf-connecting-ip": "203.0.113.3" });
    const id = grantId((await browser().get(json.verification_uri_complete)).text);
    await (await worker.db()).prepare("UPDATE agent_grants SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), id).run();
    expect((await browser().post("/connect/decide", { id, answer: "allow", sure: "yes" })).status).toBe(410);
    expect((await collect(json.device_code)).json.error).toBe("expired_token");
  });

  test("Allow needs the box ticked, as a separate click", async () => {
    const { json } = await ask("Clickjack", { "cf-connecting-ip": "203.0.113.7" });
    const question = await browser().get(json.verification_uri_complete);
    expect(question.text).toMatch(/type="checkbox" name="sure" value="yes" required/);
    expect((await browser().post("/connect/decide", { id: grantId(question.text), answer: "allow" })).status).toBe(400);
    expect((await collect(json.device_code)).json.error).toBe("authorization_pending");
  });

  test("an approval can be taken back before the agent collects its token", async () => {
    const { json } = await ask("Hasty", { "cf-connecting-ip": "203.0.113.8" });
    const id = grantId((await browser().get(json.verification_uri_complete)).text);
    await browser().post("/connect/decide", { id, answer: "allow", sure: "yes" });
    expect((await browser().get("/connect")).text).toContain(id);
    await browser(OTHER).post("/connect/revoke", { id });
    expect((await browser().get("/connect")).text).toContain(id);
    await browser().post("/connect/revoke", { id });
    expect((await collect(json.device_code)).json.error).toBe("access_denied");
  });

  test("Disconnect wins even when the agent collects its token at that moment", async () => {
    for (let i = 0; i < 10; i++) {
      const { json } = await ask("Racer", { "cf-connecting-ip": `203.0.113.${20 + i}` });
      const id = grantId((await browser().get(json.verification_uri_complete)).text);
      await browser().post("/connect/decide", { id, answer: "allow", sure: "yes" });
      const [got] = await Promise.all([collect(json.device_code), i ? browser().post("/connect/revoke", { id }) : null]);
      if (!i) await browser().post("/connect/revoke", { id }); // a page loaded before the agent collected
      const token = got.json.access_token;
      if (token) expect((await http("/api/v1/whoami", { headers: bearer(token) })).status).toBe(401);
      else expect(got.json.error).toMatch(/access_denied|invalid_grant/);
    }
  });

  test("a hosted page can't load the approval page as an image or frame", async () => {
    for (const dest of ["image", "iframe", "empty"]) {
      const r = await http("/connect?code=BCDF-GHJK", { headers: { cookie: `access=${OWNER}`, "sec-fetch-dest": dest } });
      expect({ dest, status: r.status }).toEqual({ dest, status: 403 });
    }
    const load = (more: Record<string, string>) => http("/connect", { headers: { cookie: `access=${OWNER}`, "sec-fetch-dest": "document", ...more } });
    expect((await load({ "sec-purpose": "prefetch;prerender" })).status).toBe(403);
    expect((await load({})).status).toBe(200);
  });

  test("a link from another site is loaded again from here once, so a Strict session cookie arrives", async () => {
    const path = `${worker.url}/connect?code=BCDF-GHJK`;
    const first = await http(path, { headers: { "sec-fetch-site": "cross-site" } });
    expect(first.text).toContain('http-equiv="refresh" content="0;url=/connect?code=BCDF-GHJK&amp;again=1"');
    const still = await http(`${path}&again=1`, { headers: { "sec-fetch-site": "cross-site" } });
    expect(still.text).not.toContain("http-equiv");
    expect(still.text).toContain("new tab");
    expect((await http(path, { headers: { "sec-fetch-site": "same-origin" } })).text).toContain("Your vitrine token");
  });

  test("a name can't inject markup or hide characters", async () => {
    const { json } = await ask('<img src=x onerror=alert(1)>"\u202Eevil\u200B', { "cf-connecting-ip": "203.0.113.4" });
    const { text } = await browser().get(json.verification_uri_complete);
    expect(text).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;evil");
    expect(text).not.toContain("<img");
    expect(cleanName("  \n ")).toBe("Unnamed agent");
  });

  test("the page says when a request came from somewhere else", async () => {
    const { json } = await ask("Far", { "cf-connecting-ip": "203.0.113.5", "cf-ipcountry": "NL" });
    const view = (ip: string) => http(json.verification_uri_complete, { headers: { cookie: `access=${OWNER}`, "cf-connecting-ip": ip } });
    expect((await view("192.0.2.9")).text).toContain("a different network from yours");
    expect((await view("203.0.113.5")).text).toContain("the same network as you");
  });

  test("asking is rate limited per network", async () => {
    const from = { "cf-connecting-ip": "2001:db8:1:2::1" };
    const same64 = { "cf-connecting-ip": "2001:db8:1:2:ffff::9" };
    for (let i = 0; i < 10; i++) expect((await ask("Flood", from)).status).toBe(200);
    const limited = await ask("Flood", same64);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // Spreading over a customer's other /64s runs out too, writes nothing more, and leaves others alone.
    const statuses: number[] = [];
    for (let i = 0; i < 60; i++) statuses.push((await ask("Flood", { "cf-connecting-ip": `2001:db8:1:${(256 + i).toString(16)}::1` })).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(39);
    const row = await (await worker.db()).prepare("SELECT max(count) AS n, count(*) AS keys FROM rate_counters WHERE key LIKE 'device/2001:db8:1:%'").first<{ n: number; keys: number }>();
    expect(row).toEqual({ n: 50, keys: 41 });
    expect((await ask("Someone else", { "cf-connecting-ip": "2001:db8:2::1" })).status).toBe(200);
  });
});

describe("what an agent token can do", () => {
  test("acts as the person, never as admin, and can't get itself more", async () => {
    const token = await connected(); // approved by an admin
    expect((await http("/api/v1/whoami", { headers: bearer(token) })).json).toEqual({ principal: OWNER, via: "agent", admin: false });
    expect((await http("/api/v1/whoami", { headers: { cookie: `access=${OWNER}` } })).json.admin).toBe(true);
    expect((await http("/api/v1/tokens", { headers: bearer(token), json: { name: "more" } })).status).toBe(403);
    // Someone else's private page stays invisible, though an admin could see it.
    const theirs = await http("/api/v1/artifacts", { headers: bearer(await connected(OTHER)), json: { files: [{ path: "index.html", content: "x" }] } });
    expect((await http(`/api/v1/artifacts/${theirs.json.artifact.id}`, { headers: bearer(token) })).status).toBe(404);
    // It can't become a browser session.
    const login = await browser(OTHER).post("/login", { token });
    expect(login.headers.get("set-cookie")).toBeNull();
  });

  test("the person can see and disconnect their own agents; admins see all", async () => {
    const token = await connected(OWNER, "Short-lived");
    const list = await browser().get("/connect");
    const id = new RegExp(`Short-lived<br>[\\s\\S]*?value="(agt_[^"]+)"`).exec(list.text)![1];
    expect((await browser(OTHER).get("/connect")).text).not.toContain("Short-lived");
    await browser(OTHER).post("/connect/revoke", { id });
    expect((await http("/api/v1/whoami", { headers: bearer(token) })).status).toBe(200);
    expect((await browser().post("/connect/revoke", { id }, "https://evil.example")).status).toBe(403);
    expect((await browser().post("/connect/revoke", { id })).status).toBe(303);
    expect((await http("/api/v1/whoami", { headers: bearer(token) })).status).toBe(401);

    const second = await connected(OWNER, "Second");
    const all = (await http("/api/v1/tokens", { headers: bearer(BOOT) })).json.agents;
    expect(JSON.stringify(all)).not.toContain("hash");
    const target = all.find((a: any) => a.name === "Second");
    expect((await http(`/api/v1/tokens/${target.id}`, { method: "DELETE", headers: bearer(BOOT) })).status).toBe(200);
    expect((await http("/api/v1/whoami", { headers: bearer(second) })).status).toBe(401);
  });

  test("it expires", async () => {
    const token = await connected(OWNER, "Old");
    await (await worker.db()).prepare("UPDATE agent_tokens SET expires_at = ? WHERE name = 'Old'").bind(new Date(Date.now() - 1000).toISOString()).run();
    expect((await http("/api/v1/whoami", { headers: bearer(token) })).status).toBe(401);
  });

  test("approved from a token's browser session, it dies with that token", async () => {
    const { json: made } = await http("/api/v1/tokens", { headers: bearer(BOOT), json: { name: "dana", principal: "dana" } });
    const { json } = await ask("Dana's agent", { "cf-connecting-ip": "203.0.113.6" });
    // Straight at the Worker, as on a server without Access: sign in on the way to the question.
    const link = worker.url + new URL(json.verification_uri_complete).pathname + new URL(json.verification_uri_complete).search;
    const signIn = await http(link);
    expect(signIn.status).toBe(401);
    const next = /name="next" value="([^"]+)"/.exec(signIn.text)![1];
    const login = await http(`${worker.url}/login`, { headers: { origin }, form: { token: made.token, next } });
    expect(login.headers.get("location")).toBe(next);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const id = grantId((await http(link, { headers: { cookie } })).text);
    expect((await http(`${worker.url}/connect/decide`, { headers: { cookie, origin }, form: { id, answer: "allow", sure: "yes" } })).status).toBe(200);
    const token = (await collect(json.device_code)).json.access_token;
    expect((await http("/api/v1/whoami", { headers: bearer(token) })).json.principal).toBe("dana");
    await http(`/api/v1/tokens/${made.id}`, { method: "DELETE", headers: bearer(BOOT) });
    expect((await http("/api/v1/whoami", { headers: bearer(token) })).status).toBe(401);
  });
});

describe("OAuth edges", () => {
  const redirect = "https://client.example/cb?x=1";
  const register = async (uris: unknown = [redirect]) => http("/api/v1/oauth/register", { json: { client_name: "Edge", redirect_uris: uris } });
  const verifier = "v".repeat(50);
  const challenge = () => new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
  const authorize = (q: Record<string, string>) => `/connect/authorize?${new URLSearchParams({ response_type: "code", redirect_uri: redirect, code_challenge: challenge(), code_challenge_method: "S256", ...q })}`;

  test("never redirects to an address the client didn't register", async () => {
    const { client_id } = (await register()).json;
    for (const q of [{ client_id, redirect_uri: "https://evil.example/cb" }, { client_id: client_id + "x" }, { client_id: "https://client.example/meta.json" }]) {
      const r = await browser().get(authorize(q));
      expect(r.status).toBe(400);
      expect(r.headers.get("location")).toBeNull();
    }
    for (const bad of [[], ["http://client.example/cb"], ["javascript:alert(1)"], ["https://u:p@client.example/"], ["https://client.example/#f"], "https://client.example/"]) {
      expect((await register(bad)).json.error).toBe("invalid_redirect_uri");
    }
    // Nor to a page on this server, where whoever published it could read the code; not even at another port.
    expect((await register([`${origin}/a/x/live/`])).json.error).toBe("invalid_redirect_uri");
    const loop = (await register(["http://127.0.0.1:1/cb"])).json.client_id;
    expect((await browser().get(authorize({ client_id: loop, redirect_uri: `${origin}/cb` }))).status).toBe(400);
  });

  test("requires PKCE S256 and this server as the resource, and reports it to the client", async () => {
    const { client_id } = (await register()).json;
    const cases: [Record<string, string>, string][] = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
    ];
    for (const [q, error] of cases) {
      const r = await browser().get(authorize({ client_id, state: "s", ...q }));
      // A link, not a redirect: anyone can register an address.
      expect(r.headers.get("location")).toBeNull();
      expect(r.text).not.toContain("http-equiv");
      const to = new URL(/href="(https:\/\/client[^"]+)"/.exec(r.text)![1].replaceAll("&amp;", "&"));
      expect(to.origin).toBe("https://client.example");
      expect(Object.fromEntries(to.searchParams)).toMatchObject({ x: "1", error, state: "s", iss: origin });
    }
  });

  test("a body that isn't a form is a 400", async () => {
    const headers = { "content-type": "multipart/form-data" };
    const bad = (path: string, more = {}) => fetch(origin + path, { method: "POST", headers: { ...headers, ...more }, body: "nonsense" });
    expect((await bad("/api/v1/oauth/token")).status).toBe(400);
    expect((await bad("/connect/decide", { cookie: `access=${OWNER}`, origin })).status).toBe(400);
  });

  test("a code needs its verifier and its client; declining tells the client", async () => {
    const { client_id } = (await register()).json;
    const other = (await register(["https://other.example/cb"])).json.client_id;
    const answer = async (a: string) => {
      const id = grantId((await browser().get(authorize({ client_id }))).text);
      const { text } = await browser().post("/connect/decide", { id, answer: a, sure: "yes" });
      return new URL(/content="0;url=([^"]+)"/.exec(text)![1].replaceAll("&amp;", "&"));
    };
    expect((await answer("decline")).searchParams.get("error")).toBe("access_denied");
    const code = (await answer("allow")).searchParams.get("code")!;
    const exchange = (f: Record<string, string>) => http("/api/v1/oauth/token", { form: { grant_type: "authorization_code", code, client_id, code_verifier: verifier, ...f } });
    expect((await exchange({ code_verifier: "w".repeat(50) })).json.error).toBe("invalid_grant");
    expect((await exchange({ client_id: other })).json.error).toBe("invalid_grant");
    expect((await exchange({ redirect_uri: "https://client.example/other" })).json.error).toBe("invalid_grant");
    expect((await exchange({ resource: "https://other.example" })).json.error).toBe("invalid_target");
    expect((await exchange({})).status).toBe(200);
  });

  test("small parsers", () => {
    expect(normalizeUserCode(" bcdf ghjk ")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("BCDF")).toBeNull();
    expect(networksOf("2001:db8::1")).toEqual(networksOf("2001:0db8:0:0:9::"));
    expect(networksOf("2001:db8:0:1::1")).toEqual({ network: "2001:db8:0:1::/64", block: "2001:db8:0::/48" });
    expect(networksOf("192.0.2.1")).toEqual({ network: "192.0.2.1", block: "192.0.2.1" });
    const own = ["https://v.example", "https://content.example"];
    for (const here of ["https://v.example/a/x/live/", "https://V.example.:8443/", "https://v.example../", "https://localhost:8788/a/x/live/", "https://content.example/", "http://127.0.0.1:8788/a/x/live/", "http://localhost:8788/%61/x/live/"]) {
      expect({ here, own: redirectsHere(new URL(here), own) }).toEqual({ here, own: true });
    }
    expect(redirectsHere(new URL("http://localhost:9999/cb"), ["http://127.0.0.1:9999"])).toBe(true);
    for (const elsewhere of ["https://client.example/a/cb", "http://localhost:9998/cb"]) expect(redirectsHere(new URL(elsewhere), [...own, "http://127.0.0.1:9999"])).toBe(false);
    const client = { name: "n", redirect_uris: ["http://127.0.0.1/cb"] };
    expect(redirectRegistered(client, "http://127.0.0.1:5555/cb")).toBe(true);
    expect(redirectRegistered(client, "http://127.0.0.1:5555/other")).toBe(false);
    expect(redirectRegistered(client, "http://localhost:5555/cb")).toBe(false);
    expect(parseRedirectUri("http://localhost.evil.example/cb")).toBeNull();
    for (const bad of ["https://evil.example/connect", "//evil.example/connect", "/app/", "/connect/decide", "/connect/../login", null]) expect(connectPath(bad, "https://v.example")).toBeNull();
    expect(connectPath("/connect?code=A", "https://v.example")).toBe("/connect?code=A");
  });
});

describe("without Cloudflare in front", () => {
  test("no shared per-network limit, no made-up addresses, and a new bootstrap token ends what the old one started", async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const s = await startServer({ APP_ORIGIN: url, BOOTSTRAP_TOKEN: "vt_first" }, port);
    try {
      const login = await http(`${url}/login`, { headers: { origin: url }, form: { token: "vt_first" } });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      let last: any;
      for (let i = 0; i < 15; i++) last = await http(`${url}/api/v1/oauth/device`, { headers: { "cf-connecting-ip": "192.0.2.1" }, form: { client_name: "Self-hosted" } });
      expect(last.status).toBe(200);
      const question = await http(`${url}/connect?code=${last.json.user_code}`, { headers: { cookie } });
      expect(question.text).not.toContain("Asked from");
      await http(`${url}/connect/decide`, { headers: { cookie, origin: url }, form: { id: grantId(question.text), answer: "allow", sure: "yes" } });
      const token = (await http(`${url}/api/v1/oauth/token`, { form: { grant_type: DEVICE_GRANT, device_code: last.json.device_code } })).json.access_token;
      const who = (headers: Record<string, string>) => http(`${url}/api/v1/whoami`, { headers });
      expect((await who(bearer(token))).json).toEqual({ principal: "admin", via: "agent", admin: false });
      expect((await who({ cookie })).json.admin).toBe(true);
      const db = await s.db();
      await db.prepare("UPDATE agent_tokens SET parent_id = 'bootstrap:old'").run();
      await db.prepare("UPDATE token_sessions SET parent_id = 'bootstrap:old'").run();
      expect((await who(bearer(token))).status).toBe(401);
      expect((await who({ cookie })).json.principal).not.toBe("admin");
    } finally {
      await s.stop();
    }
  });
});
