// End-to-end: real workerd via Miniflare (scripts/worker.ts), real HTTP, real MCP client.
// create → edit → conflict → rollback → visibility → KV → isolation headers → MCP.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { request as httpRequest } from "node:http";
import { type Server, freePort, startServer, started } from "./harness";

const BOOT = "vt_test_bootstrap_" + crypto.randomUUID().replace(/-/g, "");
const SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
/** Proxy identities (Tailscale/Access) are emails; alice's token uses the same principal. */
const ALICE = "alice@example.com";
/** Like the local target: APP_ORIGIN is the tailnet name `tailscale serve` forwards as Host. */
const TAILNET_ORIGIN = "https://vitrine.tailnet.example:8446";

let main: Server;
let split: Server;
let tailnet: Server;
let alice = "";
let bob = "";

type Json = Record<string, any>;

async function call(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string>; base?: string } = {},
) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch((opts.base ?? main.url) + path, {
    method,
    headers,
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    redirect: "manual",
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

const page = (body: string) =>
  `<!doctype html>\n<html><head><meta charset="utf-8"><title>t</title><link rel="stylesheet" href="style.css"></head><body>${body}</body></html>`;

beforeAll(async () => {
  const [mainPort, splitPort] = [await freePort(), await freePort()];
  [main, split, tailnet] = await Promise.all([
    startServer({ BOOTSTRAP_TOKEN: BOOT, TRUST_TAILSCALE_HEADERS: "1", APP_ORIGIN: `http://127.0.0.1:${mainPort}` }, mainPort),
    startServer({ BOOTSTRAP_TOKEN: BOOT, CONTENT_ORIGIN: `http://localhost:${splitPort}`, APP_ORIGIN: `http://127.0.0.1:${splitPort}` }, splitPort),
    startServer({ BOOTSTRAP_TOKEN: BOOT, TRUST_TAILSCALE_HEADERS: "1", APP_ORIGIN: TAILNET_ORIGIN }),
  ]);
  for (const who of ["alice", "bob"]) {
    const r = await call("POST", "/api/v1/tokens", { token: BOOT, body: { name: `${who}-laptop`, principal: who === "alice" ? ALICE : who } });
    expect(r.status).toBe(201);
    if (who === "alice") alice = r.json.token;
    else bob = r.json.token;
  }
}, 90_000);

afterAll(async () => {
  await Promise.all(started.map((s) => s.stop()));
});

describe("auth", () => {
  test("writes need auth; bad tokens are 401; whoami", async () => {
    expect((await call("POST", "/api/v1/artifacts", { body: { files: [] } })).json.error).toBe("unauthorized");
    expect((await call("GET", "/api/v1/artifacts", { token: "vt_nope" })).status).toBe(401);
    const me = await call("GET", "/api/v1/whoami", { token: alice });
    expect(me.json).toMatchObject({ principal: ALICE, admin: false });
    expect((await call("POST", "/api/v1/tokens", { token: alice, body: { name: "x" } })).status).toBe(403);
  });

  test("revoked tokens stop working", async () => {
    const t = await call("POST", "/api/v1/tokens", { token: BOOT, body: { name: "tmp", principal: "carol" } });
    expect((await call("GET", "/api/v1/whoami", { token: t.json.token })).status).toBe(200);
    expect((await call("DELETE", `/api/v1/tokens/${t.json.id}`, { token: BOOT })).status).toBe(200);
    expect((await call("GET", "/api/v1/whoami", { token: t.json.token })).status).toBe(401);
  });
});

describe("artifact lifecycle", () => {
  let id = "";
  let v1 = "";
  let live = "";

  test("create requires index.html and enforces limits", async () => {
    const noIndex = await call("POST", "/api/v1/artifacts", { token: alice, body: { title: "x", files: [{ path: "a.html", content: "x" }] } });
    expect(noIndex.status).toBe(400);
    expect(noIndex.json.error).toBe("missing_index");
    const many = Array.from({ length: 257 }, (_, i) => ({ path: i === 0 ? "index.html" : `f${i}.txt`, content: "x" }));
    const tooMany = await call("POST", "/api/v1/artifacts", { token: alice, body: { files: many } });
    expect(tooMany.status).toBe(413);
    expect(tooMany.json.error).toBe("payload_too_large");
    const badPath = await call("POST", "/api/v1/artifacts", { token: alice, body: { files: [{ path: "../index.html", content: "x" }] } });
    expect(badPath.json.error).toBe("invalid_request");
  });

  test("create", async () => {
    const r = await call("POST", "/api/v1/artifacts", {
      token: alice,
      body: {
        title: "Lifecycle",
        icon: "chart",
        label: "first",
        files: [
          { path: "index.html", content: page("<h1>One</h1><p>alpha</p><p>beta</p><p>beta</p>") },
          { path: "style.css", content: "h1{color:red}" },
          { path: "img/dot.png", content: "iVBORw0KGgo=", encoding: "base64" },
        ],
      },
    });
    expect(r.status).toBe(201);
    id = r.json.artifact.id;
    v1 = live = r.json.artifact.live_version;
    expect(v1).toMatch(/^v_[0-9A-Z]{26}$/);
    expect(r.json.artifact).toMatchObject({ title: "Lifecycle", icon: "chart", owner: ALICE, visibility: "private" });
    // compact by default: no manifest, urls once at the top level
    expect(r.json.version).toMatchObject({ id: v1, label: "first", file_count: 3, parent_version: null });
    expect(r.json.version.files).toBeUndefined();
    expect(r.json.artifact.urls).toBeUndefined();
    expect(r.json.urls.viewer).toBe(`${main.url}/v/${id}`);
    expect(r.json.urls.preview).toContain(`/a/${id}/${v1}~`);
    const full = await call("GET", `/api/v1/artifacts/${id}/versions/${v1}`, { token: alice });
    expect(Object.keys(full.json.files).sort()).toEqual(["img/dot.png", "index.html", "style.css"]);
    expect(full.json.files["img/dot.png"]).toMatchObject({ size: 8, content_type: "image/png" });
  });

  test("read: metadata, file list, raw file", async () => {
    expect((await call("GET", `/api/v1/artifacts/${id}`, { token: alice })).json.live_version).toBe(v1);
    const files = await call("GET", `/api/v1/artifacts/${id}/files`, { token: alice });
    expect(files.json.version).toBe(v1);
    const raw = await call("GET", `/api/v1/artifacts/${id}/files/style.css`, { token: alice });
    expect(raw.text).toBe("h1{color:red}");
    expect(raw.headers.get("content-security-policy")).toContain("sandbox");
    expect((await call("GET", `/api/v1/artifacts/${id}/files/nope.css`, { token: alice })).status).toBe(404);
  });

  test("publish patch; conflict on stale base; base_version required", async () => {
    const r = await call("POST", `/api/v1/artifacts/${id}/versions?verbose=1`, {
      token: alice,
      body: { base_version: live, files: [{ path: "extra.txt", content: "hello" }], label: "second" },
    });
    expect(r.status).toBe(201);
    expect(r.json.version.parent_version).toBe(v1);
    expect(Object.keys(r.json.version.files)).toContain("style.css");
    live = r.json.artifact.live_version;

    const stale = await call("POST", `/api/v1/artifacts/${id}/versions`, {
      token: alice,
      body: { base_version: v1, files: [{ path: "x.txt", content: "x" }] },
    });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ error: "conflict", live_version: live });

    const noBase = await call("POST", `/api/v1/artifacts/${id}/versions`, { token: alice, body: { files: [{ path: "x.txt", content: "x" }] } });
    expect(noBase.status).toBe(400);
    expect(noBase.json).toMatchObject({ error: "base_version_required", live_version: live });

    expect((await call("POST", `/api/v1/artifacts/${id}/versions`, { token: bob, body: { base_version: live, files: [] } })).status).toBe(404);
  });

  test("replace mode and remove", async () => {
    const r = await call("POST", `/api/v1/artifacts/${id}/versions?verbose=1`, {
      token: alice,
      body: { base_version: live, remove: ["extra.txt"] },
    });
    expect(r.status).toBe(201);
    expect(Object.keys(r.json.version.files)).not.toContain("extra.txt");
    expect(r.json.version.files["index.html"].sha256).toMatch(/^[0-9a-f]{64}$/);
    live = r.json.artifact.live_version;
  });

  test("concurrent publishes on the same base: exactly one wins", async () => {
    const results = await Promise.all(
      [1, 2, 3].map((n) =>
        call("POST", `/api/v1/artifacts/${id}/versions`, {
          token: alice,
          body: { base_version: live, files: [{ path: "race.txt", content: String(n) }] },
        }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    live = results.find((r) => r.status === 201)!.json.artifact.live_version;
  });

  test("edits: atomic, 422 names the failing edit", async () => {
    const ambiguous = await call("POST", `/api/v1/artifacts/${id}/edits`, {
      token: alice,
      body: { base_version: live, edits: [{ old_text: "One", new_text: "Two" }, { old_text: "beta", new_text: "gamma" }] },
    });
    expect(ambiguous.status).toBe(422);
    expect(ambiguous.json).toMatchObject({ error: "edit_failed", index: 1, reason: "ambiguous", matches: 2 });
    expect((await call("GET", `/api/v1/artifacts/${id}`, { token: alice })).json.live_version).toBe(live);

    const missing = await call("POST", `/api/v1/artifacts/${id}/edits`, {
      token: alice,
      body: { base_version: live, edits: [{ old_text: "zzz", new_text: "y" }] },
    });
    expect(missing.json).toMatchObject({ error: "edit_failed", index: 0, reason: "not_found" });

    const ok = await call("POST", `/api/v1/artifacts/${id}/edits`, {
      token: alice,
      body: {
        base_version: live,
        edits: [
          { old_text: "<h1>One</h1>", new_text: "<h1>Two</h1>" },
          { old_text: "<p>beta</p><p>beta</p>", new_text: "<p>beta</p>" },
          { old_text: "<p>beta</p>", new_text: "<p>gamma</p>" },
        ],
      },
    });
    expect(ok.status).toBe(201);
    live = ok.json.artifact.live_version;
    const html = await call("GET", `/api/v1/artifacts/${id}/files/index.html`, { token: alice });
    expect(html.text).toContain("<h1>Two</h1><p>alpha</p><p>gamma</p></body>");

    const stale = await call("POST", `/api/v1/artifacts/${id}/edits`, {
      token: alice,
      body: { base_version: v1, edits: [{ old_text: "Two", new_text: "Three" }] },
    });
    expect(stale.status).toBe(409);
  });

  test("versions + rollback", async () => {
    const hist = await call("GET", `/api/v1/artifacts/${id}/versions`, { token: alice });
    expect(hist.json.live_version).toBe(live);
    expect(hist.json.versions[0].id).toBe(live);
    expect(hist.json.versions.at(-1)).toMatchObject({ id: v1, label: "first", parent_version: null });

    const stale = await call("POST", `/api/v1/artifacts/${id}/rollback`, { token: alice, body: { version: v1, base_version: v1 } });
    expect(stale.status).toBe(409);
    const rb = await call("POST", `/api/v1/artifacts/${id}/rollback`, { token: alice, body: { version: v1, base_version: live } });
    expect(rb.status).toBe(201);
    expect(rb.json.version.parent_version).toBe(live);
    live = rb.json.artifact.live_version;
    const html = await call("GET", `/api/v1/artifacts/${id}/files/index.html`, { token: alice });
    expect(html.text).toContain("<h1>One</h1>");
    const old = await call("GET", `/api/v1/artifacts/${id}/files/index.html?version=${v1}`, { token: alice });
    expect(old.text).toBe(html.text);
    // base_version is advisory on rollback: omitted → the current live version is the base
    const noBase = await call("POST", `/api/v1/artifacts/${id}/rollback`, { token: alice, body: { version: v1 } });
    expect(noBase.status).toBe(201);
    expect(noBase.json.version.parent_version).toBe(live);
    live = noBase.json.artifact.live_version;
  });

  test("visibility: private → unlisted → public", async () => {
    // private: invisible to anonymous and to bob, including content URLs.
    expect((await call("GET", `/api/v1/artifacts/${id}`)).status).toBe(404);
    expect((await call("GET", `/api/v1/artifacts/${id}`, { token: bob })).status).toBe(404);
    expect((await call("GET", `/a/${id}/live/`)).status).toBe(404);
    expect((await call("GET", `/v/${id}`)).status).toBe(404);
    expect((await call("PATCH", `/api/v1/artifacts/${id}`, { token: bob, body: { visibility: "public" } })).status).toBe(404);
    // signed preview URL works for private content; a tampered one does not.
    const meta = await call("GET", `/api/v1/artifacts/${id}`, { token: alice });
    const preview = new URL(meta.json.urls.preview);
    expect((await call("GET", preview.pathname)).status).toBe(200);
    expect((await call("GET", preview.pathname.replace(/~[^~/]+\/$/, "~AAAA/"))).status).toBe(404);

    const unl = await call("PATCH", `/api/v1/artifacts/${id}`, { token: alice, body: { visibility: "unlisted", base_version: live } });
    expect(unl.status).toBe(200);
    expect(unl.json.visibility).toBe("unlisted");
    expect((await call("PATCH", `/api/v1/artifacts/${id}`, { token: alice, body: { visibility: "unlisted", base_version: v1 } })).status).toBe(409);
    expect((await call("GET", `/api/v1/artifacts/${id}`)).status).toBe(200);
    expect((await call("GET", `/a/${id}/live/`)).status).toBe(200);
    expect((await call("GET", "/api/v1/artifacts?scope=public")).json.artifacts.map((a: Json) => a.id)).not.toContain(id);
    expect((await call("PATCH", `/api/v1/artifacts/${id}`, { token: bob, body: { visibility: "public" } })).status).toBe(403);

    await call("PATCH", `/api/v1/artifacts/${id}`, { token: alice, body: { visibility: "public" } });
    expect((await call("GET", "/api/v1/artifacts?scope=public")).json.artifacts.map((a: Json) => a.id)).toContain(id);
    expect((await call("GET", "/explore")).status).toBe(200);
    expect((await call("GET", "/explore")).text).toContain('src="/app/main.js"');
    expect((await call("GET", "/api/v1/artifacts?query=Lifecy", { token: alice })).json.artifacts).toHaveLength(1);
    expect((await call("GET", "/api/v1/artifacts", { token: bob })).json.artifacts).toHaveLength(0);
  });

  test("storage: shared + user scopes, identified viewers write, anonymous read-only, incr", async () => {
    // artifact is public here: alice owns it, bob is an identified non-owner, anonymous can view.
    const kv = (key = "") => `/api/v1/artifacts/${id}/kv${key ? `/${key}` : ""}`;
    const put = await call("PUT", kv("score"), { token: alice, body: { value: { n: 1, tags: ["a"] } } });
    expect(put.json).toMatchObject({ key: "score", scope: "shared" });
    // any identified viewer may write the shared scope (multi-visitor apps)
    expect((await call("PUT", kv("scores%2Fbob"), { token: bob, body: { value: 7 } })).status).toBe(200);
    expect((await call("GET", kv("score"))).json.value).toEqual({ n: 1, tags: ["a"] });
    expect((await call("GET", kv("scores%2Fbob"))).json.value).toBe(7);
    expect((await call("GET", `${kv()}?prefix=scores`)).json.keys.map((k: Json) => k.key)).toEqual(["scores/bob"]);
    // anonymous: read-only on shared, no user scope
    const anon = await call("PUT", kv("score"), { body: { value: 2 } });
    expect(anon.status).toBe(403);
    expect(anon.json.error).toBe("read_only");
    expect((await call("POST", kv("votes"), { body: { op: "incr" } })).json.error).toBe("read_only");
    expect((await call("GET", `${kv("x")}?scope=user`)).status).toBe(401);
    expect((await call("GET", `${kv()}?scope=bogus`)).json.error).toBe("invalid_request");

    // user scope: one namespace per principal, invisible to others and to the shared scope
    await call("PUT", `${kv("pick")}?scope=user`, { token: alice, body: { value: "alice-pick" } });
    await call("PUT", `${kv("pick")}?scope=user`, { token: bob, body: { value: "bob-pick" } });
    expect((await call("GET", `${kv("pick")}?scope=user`, { token: alice })).json.value).toBe("alice-pick");
    expect((await call("GET", `${kv("pick")}?scope=user`, { token: bob })).json).toMatchObject({ value: "bob-pick", scope: "user" });
    expect((await call("GET", kv("pick"))).status).toBe(404);
    expect((await call("GET", `${kv()}?scope=user`, { token: bob })).json.keys.map((k: Json) => k.key)).toEqual(["pick"]);
    expect((await call("DELETE", `${kv("pick")}?scope=user`, { token: bob })).json).toMatchObject({ deleted: true, scope: "user" });
    expect((await call("GET", `${kv("pick")}?scope=user`, { token: alice })).json.value).toBe("alice-pick");

    // incr: atomic, starts at 0, concurrent callers never lose updates
    expect((await call("POST", kv("votes%2Fa"), { token: bob, body: { op: "incr" } })).json).toMatchObject({ value: 1, scope: "shared" });
    const many = await Promise.all(
      Array.from({ length: 10 }, (_, i) => call("POST", kv("votes%2Fa"), { token: i % 2 ? alice : bob, body: { op: "incr", delta: 2 } })),
    );
    expect(many.every((r) => r.status === 200)).toBe(true);
    expect((await call("GET", kv("votes%2Fa"))).json.value).toBe(21);
    expect((await call("POST", kv("votes%2Fa"), { token: alice, body: { op: "incr", delta: -1.5 } })).json.value).toBe(19.5);
    const nan = await call("POST", kv("score"), { token: alice, body: { op: "incr" } });
    expect(nan.status).toBe(409);
    expect(nan.json.error).toBe("not_a_number");
    expect((await call("POST", kv("score"), { token: alice, body: { op: "nope" } })).status).toBe(400);
    expect((await call("POST", kv("x"), { token: alice, body: { op: "incr", delta: "2" } })).status).toBe(400);
    expect((await call("POST", `${kv("mine")}?scope=user`, { token: bob, body: { op: "incr", delta: 5 } })).json.value).toBe(5);

    const big = await call("PUT", kv("big"), { token: alice, body: { value: "x".repeat(70_000) } });
    expect(big.status).toBe(413);
    expect((await call("DELETE", kv("score"), { token: bob })).json.deleted).toBe(true);
    expect((await call("GET", kv("score"))).status).toBe(404);
    expect((await call("GET", `${kv("score")}?optional=1`)).json).toMatchObject({ value: null, found: false });
    // private artifacts: non-owners cannot see storage at all
    const priv = await call("POST", "/api/v1/artifacts", { token: alice, body: { files: [{ path: "index.html", content: "p" }] } });
    expect((await call("PUT", `/api/v1/artifacts/${priv.json.artifact.id}/kv/k`, { token: bob, body: { value: 1 } })).status).toBe(404);
  });

  test("isolation headers on content", async () => {
    const r = await call("GET", `/a/${id}/live/`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(r.headers.get("cache-control")).toBe("no-cache");
    // bridge shim injected after <head>, doctype stays first
    expect(r.text.startsWith("<!doctype html>")).toBe(true);
    expect(r.text).toContain("<head><script data-vitrine-bridge>");
    expect(r.text).toContain("const N=null,");
    // the viewer's bridge nonce (?vn=) is injected and the body is never cached; malformed nonces are ignored
    const vn = (await call("GET", `/api/v1/artifacts/${id}/viewer`)).json.vn as string;
    const withNonce = await call("GET", `/a/${id}/live/?vn=${vn}`);
    expect(withNonce.text).toContain(`const N="${vn}",`);
    expect(withNonce.headers.get("cache-control")).toBe("no-store");
    expect(withNonce.headers.get("etag")).toBeNull();
    const evil = await call("GET", `/a/${id}/${v1}/?vn=${encodeURIComponent('x"};alert(1)//aaaaaaaaaaaaaaaa')}`);
    expect(evil.text).toContain("const N=null,");
    expect(evil.text).not.toContain("alert(1)");
    // non-HTML files never carry a nonce or lose caching
    expect((await call("GET", `/a/${id}/${v1}/style.css?vn=${vn}`)).headers.get("cache-control")).toContain("immutable");
    const css = await call("GET", `/a/${id}/${v1}/style.css`);
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(css.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
    expect(css.headers.get("cache-control")).toContain("immutable");
    expect((await call("GET", `/a/${id}/${v1}`)).status).toBe(301);
    // content never honors credentials, even the owner's
    await call("PATCH", `/api/v1/artifacts/${id}`, { token: alice, body: { visibility: "private" } });
    expect((await call("GET", `/a/${id}/live/`, { token: alice })).status).toBe(404);
  });

  test("viewer shell + bootstrap endpoint keep the sandboxed iframe contract", async () => {
    const ts = { "tailscale-user-login": ALICE };
    const r = await call("GET", `/v/${id}`, { headers: ts });
    expect(r.status).toBe(200);
    expect(r.text).toContain('src="/app/main.js"');
    expect(r.text).not.toContain("allow-same-origin");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const boot = await call("GET", `/api/v1/artifacts/${id}/viewer`, { headers: ts });
    expect(boot.status).toBe(200);
    expect(boot.json.sandbox).toBe(SANDBOX_CSP.replace("sandbox ", ""));
    expect(JSON.stringify(boot.json)).not.toContain("allow-same-origin");
    expect(boot.json.viewer).toEqual({ id: ALICE, isOwner: true, canWrite: true });
    expect(boot.json.src).toMatch(new RegExp(`/a/${id}/v_[0-9A-Z]{26}~\\d+~`));
    expect(boot.json.urls.viewer).toBe(`${main.url}/v/${id}`);
    expect(boot.json.versions.length).toBeGreaterThan(1);
    expect(boot.json.version.id).toBe(boot.json.artifact.live_version);
    expect(boot.json.vn).toMatch(/^[A-Za-z0-9_-]+\.\d+\.[A-Za-z0-9_-]+$/);
    // private artifact: anonymous gets 404, owner can pick an older version explicitly
    const old = await call("GET", `/api/v1/artifacts/${id}/viewer?version=${v1}`, { headers: ts });
    expect(old.status).toBe(200);
    expect(old.json.version.id).toBe(v1);
    expect(old.json.src).toContain(`/a/${id}/${v1}~`);
    expect((await call("GET", `/api/v1/artifacts/${id}/viewer?version=v_nope`, { headers: ts })).status).toBe(404);
    expect((await call("GET", `/api/v1/artifacts/${id}/viewer`)).status).toBe(404);
  });

  test("ambient (Tailscale) credentials need same-origin for writes", async () => {
    const ts = { "tailscale-user-login": ALICE };
    const files = [{ path: "index.html", content: "<p>ts</p>" }];
    const noOrigin = await call("POST", "/api/v1/artifacts", { headers: ts, body: { files } });
    expect(noOrigin.status).toBe(403);
    const nullOrigin = await call("POST", "/api/v1/artifacts", { headers: { ...ts, origin: "null" }, body: { files } });
    expect(nullOrigin.status).toBe(403);
    const same = await call("POST", "/api/v1/artifacts", { headers: { ...ts, origin: main.url }, body: { files } });
    expect(same.status).toBe(201);
    expect(same.json.artifact.owner).toBe(ALICE);
    const mine = await call("GET", "/api/v1/artifacts?scope=mine", { headers: ts });
    expect(mine.status).toBe(200);
    expect(mine.text).toContain("Lifecycle");
    const root = await call("GET", "/", { headers: { ...ts, accept: "text/html" } });
    expect(root.status).toBe(200);
    expect(root.text).toContain('src="/app/main.js"');
  });

  test("delete is soft and hides everything", async () => {
    expect((await call("DELETE", `/api/v1/artifacts/${id}`, { token: bob })).status).toBe(404);
    expect((await call("DELETE", `/api/v1/artifacts/${id}`, { token: alice })).json).toEqual({ deleted: true, id });
    expect((await call("GET", `/api/v1/artifacts/${id}`, { token: alice })).status).toBe(404);
    expect((await call("GET", `/a/${id}/live/`)).status).toBe(404);
  });
});

describe("security: hosts, proxy identity, CSRF, bridge nonce, input validation", () => {
  /** Raw HTTP so the Host header can be forged (fetch never lets you). */
  const raw = (server: Server, path: string, opts: { method?: string; host?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: Json; text: string }>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port: server.port, path, method: opts.method ?? "GET", headers: { host: opts.host ?? `127.0.0.1:${server.port}`, ...opts.headers } },
        (res) => {
          let text = "";
          res.on("data", (d) => (text += d));
          res.on("end", () => {
            let json: Json = {};
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode!, headers: res.headers, json, text });
          });
        },
      );
      req.on("error", reject);
      req.end(opts.body);
    });
  const tailnetHost = new URL(TAILNET_ORIGIN).host;
  const ts = (login: string) => ({ "tailscale-user-login": login });

  test("host allowlist: spoofed / rebound Host is rejected (421)", async () => {
    for (const server of [main, split, tailnet]) {
      const r = await raw(server, "/api/v1/health", { host: "evil.example" });
      expect(r.status).toBe(421);
      expect(r.json.error).toBe("misdirected");
    }
    expect((await raw(tailnet, "/api/v1/health", { host: "vitrine.tailnet.example" })).status).toBe(421); // port matters
    expect((await raw(tailnet, "/api/v1/health", { host: tailnetHost })).status).toBe(200);
    expect((await raw(tailnet, "/api/v1/health")).status).toBe(200); // loopback: token-only, see below
  });

  test("Tailscale identity only on APP_ORIGIN's host; loopback is token-only", async () => {
    const viaTailnet = await raw(tailnet, "/api/v1/whoami", { host: tailnetHost, headers: ts(ALICE) });
    expect(viaTailnet.json).toMatchObject({ principal: ALICE, via: "tailscale" });
    expect((await raw(tailnet, "/api/v1/whoami", { headers: ts(ALICE) })).status).toBe(401);
    expect((await raw(tailnet, "/api/v1/whoami", { headers: { authorization: `Bearer ${BOOT}` } })).json.principal).toBe("admin");
  });

  test("a proxy identity can never be admin or a token-only principal", async () => {
    for (const login of ["admin", "bob"]) {
      expect((await raw(tailnet, "/api/v1/whoami", { host: tailnetHost, headers: ts(login) })).status).toBe(401);
      expect((await call("GET", "/api/v1/whoami", { headers: ts(login) })).status).toBe(401);
    }
    const tokens = await raw(tailnet, "/api/v1/tokens", { host: tailnetHost, headers: ts("admin") });
    expect(tokens.status).toBe(401);
  });

  test("ambient writes compare Origin with APP_ORIGIN, never the request URL", async () => {
    const login = await call("POST", "/login", {
      headers: { "content-type": "application/x-www-form-urlencoded", origin: main.url },
      raw: new URLSearchParams({ token: alice }).toString(),
    });
    const cookie = `vitrine_token=${/vitrine_token=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]}`;
    const body = JSON.stringify({ files: [{ path: "index.html", content: "<p>x</p>" }] });
    const post = (host: string, origin: string) =>
      raw(main, "/api/v1/artifacts", { method: "POST", host, headers: { cookie, origin, "content-type": "application/json" }, body });
    // Host and Origin agree, but neither is APP_ORIGIN (http://127.0.0.1:<port>): a rebound or aliased name
    const alias = `localhost:${main.port}`;
    expect((await post(alias, `http://${alias}`)).status).toBe(403);
    expect((await post(`127.0.0.1:${main.port}`, main.url)).status).toBe(201);
  });

  test("login and logout need same-origin; login mints a revocable session; logout revokes it", async () => {
    const t = await call("POST", "/api/v1/tokens", { token: BOOT, body: { name: "dave", principal: "dave" } });
    const form = (token: string) => new URLSearchParams({ token }).toString();
    const login = (headers: Record<string, string>) =>
      call("POST", "/login", { headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, raw: form(t.json.token) });
    expect((await login({ origin: "https://evil.example" })).status).toBe(403);
    expect((await login({})).status).toBe(403);
    expect((await login({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    const ok = await login({ origin: main.url });
    expect(ok.status).toBe(303);
    const session = /vitrine_token=([^;]+)/.exec(ok.headers.get("set-cookie") ?? "")![1];
    expect(session).not.toBe(t.json.token);
    const cookie = { cookie: `vitrine_token=${session}` };
    expect((await call("GET", "/api/v1/whoami", { headers: cookie })).json).toMatchObject({ principal: "dave", via: "cookie" });
    // cross-site logout is refused (and leaves the session alone)
    expect((await call("POST", "/logout", { headers: { ...cookie, origin: "https://evil.example" } })).status).toBe(403);
    expect((await call("POST", "/logout", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call("GET", "/api/v1/whoami", { headers: cookie })).status).toBe(200);
    const out = await call("POST", "/logout", { headers: { ...cookie, origin: main.url } });
    expect(out.status).toBe(303);
    expect((await call("GET", "/api/v1/whoami", { headers: cookie })).status).toBe(401);
    expect((await call("GET", "/api/v1/whoami", { token: t.json.token })).status).toBe(200); // the pasted token survives
    // a session dies with the token it was minted from
    const again = /vitrine_token=([^;]+)/.exec((await login({ origin: main.url })).headers.get("set-cookie") ?? "")![1];
    expect((await call("GET", "/api/v1/whoami", { headers: { cookie: `vitrine_token=${again}` } })).status).toBe(200);
    await call("DELETE", `/api/v1/tokens/${t.json.id}`, { token: BOOT });
    expect((await call("GET", "/api/v1/whoami", { headers: { cookie: `vitrine_token=${again}` } })).status).toBe(401);
  });

  test("bridge nonce: only a viewer-minted nonce for that artifact/version is injected", async () => {
    const mk = async () =>
      (await call("POST", "/api/v1/artifacts", { token: alice, body: { visibility: "unlisted", files: [{ path: "index.html", content: "<p>n</p>" }] } })).json
        .artifact.id as string;
    const [a, b] = [await mk(), await mk()];
    const vnA = (await call("GET", `/api/v1/artifacts/${a}/viewer`)).json.vn as string;
    expect((await call("GET", `/a/${a}/live/?vn=${vnA}`)).text).toContain(`const N="${vnA}",`);
    // A's nonce handed to B's page, or any self-made well-formed value, is never injected
    expect((await call("GET", `/a/${b}/live/?vn=${vnA}`)).text).toContain("const N=null,");
    expect((await call("GET", `/a/${a}/live/?vn=${"a".repeat(32)}`)).text).toContain("const N=null,");
  });

  test("content_type must be a strict media type (400 invalid_content_type)", async () => {
    const files = (content_type: string) => [{ path: "index.html", content: "<p>x</p>", content_type }];
    const badCt = await call("POST", "/api/v1/artifacts", { token: alice, body: { files: files("text/html\r\nSet-Cookie: a=1") } });
    expect(badCt.status).toBe(400);
    expect(badCt.json.error).toBe("invalid_content_type");
    expect((await call("POST", "/api/v1/artifacts", { token: alice, body: { files: files("text/html; charset=utf-8") } })).status).toBe(201);
  });

  test("a malformed cursor is 400, not 500", async () => {
    for (const cur of ["e30", "WzFd", "bnVsbA", "WzEsMl0", "!!!"]) {
      const r = await call("GET", `/api/v1/artifacts?cursor=${cur}`, { token: alice });
      expect({ cur, status: r.status }).toEqual({ cur, status: 400 });
    }
  });
});

describe("multipart", () => {
  test("create via multipart form", async () => {
    const form = new FormData();
    form.set("title", "Multi");
    form.append("files", new File(["<h1>m</h1>"], "index.html"));
    form.append("css/a.css", new File(["a{}"], "ignored.css"));
    const res = await fetch(`${main.url}/api/v1/artifacts`, { method: "POST", headers: { authorization: `Bearer ${alice}` }, body: form });
    const j = (await res.json()) as Json;
    expect(res.status).toBe(201);
    expect(j.version.file_count).toBe(2);
    const files = await call("GET", `/api/v1/artifacts/${j.artifact.id}/files`, { token: alice });
    expect(Object.keys(files.json.files).sort()).toEqual(["css/a.css", "index.html"]);
  });
});

describe("publish a HoloRune world on its own", () => {
  const world = (n: number) => JSON.stringify({ format: "holorune.world/1", world: { entities: {}, time: n } });
  const send = async (path: string, name: string, text: string, fields: Record<string, string> = {}) => {
    const form = new FormData();
    form.append("file", new File([text], name));
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    const res = await fetch(`${main.url}/api/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${alice}` }, body: form });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const files = async (id: string) => (await call("GET", `/api/v1/artifacts/${id}/files`, { token: alice })).json.files as Json;
  const read = async (id: string, path: string) => (await call("GET", `/api/v1/artifacts/${id}/files/${path}`, { token: alice })).text;

  test("it gets a small page on the shared player, and an update under any name replaces it", async () => {
    const made = await send("/artifacts", "bubble-sort.json", world(1), { visibility: "unlisted" });
    expect(made.status).toBe(201);
    const { id, title, live_version } = made.json.artifact;
    expect(title).toBe("bubble-sort");
    const before = await files(id);
    expect(Object.keys(before).sort()).toEqual(["index.html", "world.json"]);
    expect(before["index.html"].size).toBeLessThan(600);

    const html = await read(id, "index.html");
    const scripts = [...html.matchAll(/ src="([^"]+)"/g)].map((m) => new URL(m[1], `${main.url}/a/${id}/live/`));
    expect(scripts).toHaveLength(2);
    for (const url of [...scripts, new URL("player.wasm", scripts[1])]) {
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toContain("immutable");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    }
    for (const path of ["nope/player.js", "constructor", ""]) expect((await fetch(`${main.url}/a/-/holorune/${path}`)).status).toBe(404);

    const next = await send(`/artifacts/${id}/versions`, "take-2.json", world(2), { base_version: live_version });
    expect(next.status).toBe(201);
    expect(await read(id, "world.json")).toBe(world(2));
    expect(await files(id)).toMatchObject({ "index.html": before["index.html"] });
    expect(next.json.version.file_count).toBe(2);

    const swap = await send(`/artifacts/${id}/versions`, "take-3.json", world(3), { base_version: next.json.artifact.live_version, remove: "world.json" });
    expect(swap.json.version.file_count).toBe(2);
    expect(await read(id, "world.json")).toBe(world(3));
  });

  test("a world beside someone's own page stays a plain file; other JSON still needs a page", async () => {
    const own = await send("/artifacts", "page.html", "<h1>mine</h1>");
    const { id, live_version } = own.json.artifact;
    expect((await send(`/artifacts/${id}/versions`, "scene.json", world(1), { base_version: live_version })).status).toBe(201);
    expect(Object.keys(await files(id)).sort()).toEqual(["index.html", "scene.json"]);
    expect(await read(id, "index.html")).toBe("<h1>mine</h1>");
    const live = (await call("GET", `/api/v1/artifacts/${id}`, { token: alice })).json.live_version;
    const taken = await send(`/artifacts/${id}/versions`, "w.json", world(2), { base_version: live, remove: "index.html" });
    expect(taken.status).toBe(201);
    expect(Object.keys(await files(id)).sort()).toEqual(["index.html", "scene.json", "world.json"]);
    expect((await send("/artifacts", "data.json", '{"format":"other"}')).json.error).toBe("missing_index");
    const json = await call("POST", "/api/v1/artifacts", { token: alice, body: { title: "Mine", files: [{ path: "a/w.json", content: world(3) }] } });
    expect(json.json.artifact.title).toBe("Mine");
    expect(Object.keys(await files(json.json.artifact.id)).sort()).toEqual(["index.html", "world.json"]);
  });
});

describe("publish a page with curl -F file=@page.html", () => {
  const send = async (path: string, parts: [string, string | File][]) => {
    const form = new FormData();
    for (const [k, v] of parts) form.append(k, v);
    const res = await fetch(`${main.url}/api/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${alice}` }, body: form });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const page = (html: string, name = "page.html") => new File([html], name);

  test("page.html becomes index.html, titled from <title>; an update goes to the same link", async () => {
    const made = await send("/artifacts", [["file", page("<title>Q3 &amp;\n plan</title><h1>Draft</h1>")], ["img/a.svg", page("<svg/>", "x.svg")]]);
    expect(made.status).toBe(201);
    const { id, title, live_version } = made.json.artifact;
    expect(title).toBe("Q3 & plan");
    expect(Object.keys((await call("GET", `/api/v1/artifacts/${id}/files`, { token: alice })).json.files).sort()).toEqual(["img/a.svg", "index.html"]);

    const noBase = await send(`/artifacts/${id}/versions`, [["file", page("<h1>Final</h1>")]]);
    expect(noBase.status).toBe(400);
    expect(noBase.json.message).toContain(`base_version=${live_version}`);

    const next = await send(`/artifacts/${id}/versions`, [["file", page("<h1>Final</h1>", "other.HTM")], ["base_version", live_version]]);
    expect(next.status).toBe(201);
    expect(next.json.urls.viewer).toBe(made.json.urls.viewer);
    expect(next.json.version.file_count).toBe(2);
    expect(next.json.artifact.title).toBe("Q3 & plan");
    expect((await call("GET", `/api/v1/artifacts/${id}/files/index.html`, { token: alice })).text).toBe("<h1>Final</h1>");
  });

  test("files keeps filenames, a given title wins, and errors name the working form", async () => {
    const kept = await send("/artifacts", [["title", "Mine"], ["files", page("<title>Other</title>", "index.html")], ["files", page("<p>", "about.html")]]);
    expect(kept.json.artifact.title).toBe("Mine");
    expect(kept.json.version.file_count).toBe(2);
    expect((await send("/artifacts", [["files", page("<p>")]])).json).toMatchObject({ error: "missing_index", message: expect.stringContaining("-F file=@page.html") });
    const { id, live_version } = kept.json.artifact;
    const about = await send(`/artifacts/${id}/versions`, [["file", page("<p>new", "about.html")], ["base_version", live_version]]);
    expect(about.json.version.file_count).toBe(2);
    expect((await call("GET", `/api/v1/artifacts/${id}/files/about.html`, { token: alice })).text).toBe("<p>new");
    expect((await call("GET", `/api/v1/artifacts/${id}/files/index.html`, { token: alice })).text).toContain("Other");
    const two = await send("/artifacts", [["file", page("<p>", "index.html")], ["file", page("<p>", "about.html")]]);
    expect(two.json.version.file_count).toBe(2);
    const edits = await fetch(`${main.url}/api/v1/artifacts/${kept.json.artifact.id}/edits`, { method: "POST", headers: { authorization: `Bearer ${alice}` }, body: "{" });
    expect(((await edits.json()) as Json).message).toBe("request body must be valid JSON");
    const raw = await fetch(`${main.url}/api/v1/artifacts`, { method: "POST", headers: { authorization: `Bearer ${alice}` }, body: "<h1>raw</h1>" });
    expect(((await raw.json()) as Json).message).toContain("-F file=@page.html");
  });
});

describe("docs endpoints", () => {
  test("guide and openapi", async () => {
    const g = await call("GET", "/api/v1/guide");
    expect(g.headers.get("content-type")).toContain("text/markdown");
    expect(g.text).toBe((await call("GET", "/llms.txt")).text);
    expect(g.text).toContain(`curl -sS ${main.url}/api/v1/artifacts -H "Authorization: Bearer $VITRINE_TOKEN" -F file=@page.html`);
    expect(g.text.length).toBeLessThan(4500);
    expect((await call("GET", "/skill.md")).text).toEndWith(g.text);
    const topics = /topic=NAME: (.*)/.exec(g.text)![1].split(", ");
    for (const topic of topics) expect((await call("GET", `/api/v1/guide?topic=${topic}`)).text).toStartWith("## ");
    expect((await call("GET", "/api/v1/guide?topic=all")).text).toContain("## Storage");
    const t = await call("GET", "/api/v1/guide?topic=concurrency");
    expect(t.status).toBe(200);
    expect(t.text.startsWith("## ")).toBe(true);
    expect((await call("GET", "/api/v1/guide?topic=nope")).json.error).toBe("unknown_topic");
    const o = await call("GET", "/api/v1/openapi.json");
    expect(o.json.openapi).toBe("3.1.0");
    expect(Object.keys(o.json.paths)).toContain("/artifacts/{id}/edits");
    expect(o.json.servers[0].url).toBe(`${main.url}/api/v1`);
    const edits = o.json.paths["/artifacts/{id}/edits"].post.responses;
    expect(edits["422"].content["application/json"].schema.$ref).toBe("#/components/schemas/EditFailed");
    // every JSON 200/201 response names a schema (no bare {type: object})
    for (const [path, item] of Object.entries<Json>(o.json.paths)) {
      for (const [method, op] of Object.entries<Json>(item)) {
        if (method === "parameters") continue;
        for (const code of ["200", "201"]) {
          const schema = op.responses[code]?.content?.["application/json"]?.schema;
          if (schema) expect({ path, method, named: Boolean(schema.$ref || schema.properties) }).toEqual({ path, method, named: true });
        }
      }
    }
    expect(Object.keys(o.json.paths["/artifacts/{id}/kv/{key}"])).toContain("post");
  });
});

describe("host split (CONTENT_ORIGIN set)", () => {
  test("content only on content host; app host redirects; content host serves no API/UI", async () => {
    const appBase = split.url; // 127.0.0.1
    const contentBase = `http://localhost:${split.port}`;
    const created = await call("POST", "/api/v1/artifacts", {
      base: appBase,
      token: BOOT,
      body: { visibility: "unlisted", files: [{ path: "index.html", content: "<p>split</p>" }] },
    });
    expect(created.status).toBe(201);
    const id = created.json.artifact.id;
    expect(created.json.urls.live).toBe(`${contentBase}/a/${id}/live/`);
    const redir = await call("GET", `/a/${id}/live/`, { base: appBase });
    expect(redir.status).toBe(302);
    expect(redir.headers.get("location")).toBe(`${contentBase}/a/${id}/live/`);
    const content = await call("GET", `/a/${id}/live/`, { base: contentBase });
    expect(content.status).toBe(200);
    expect(content.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
    expect((await call("GET", "/api/v1/health", { base: contentBase })).status).toBe(404);
    expect((await call("GET", "/", { base: contentBase })).status).toBe(404);
    // favicon on both origins
    for (const base of [appBase, contentBase]) {
      const fav = await call("GET", "/favicon.ico", { base });
      expect(fav.status).toBe(200);
      expect(fav.headers.get("content-type")).toBe("image/svg+xml");
      expect(fav.text).toContain("<svg");
    }
    expect((await call("GET", "/favicon.svg", { base: contentBase })).headers.get("content-security-policy")).toBe(SANDBOX_CSP);
    expect(created.json.urls.viewer).toBe(`${appBase}/v/${id}`);
    expect((await call("GET", `/api/v1/artifacts/${id}`, { base: appBase })).json.urls.live).toBe(`${contentBase}/a/${id}/live/`);
    const viewer = await call("GET", `/v/${id}`, { base: appBase });
    expect(viewer.status).toBe(200);
    expect(viewer.headers.get("content-security-policy")).toContain(`frame-src ${contentBase}`);
    const boot = await call("GET", `/api/v1/artifacts/${id}/viewer`, { base: appBase });
    expect(boot.json.src).toContain(`${contentBase}/a/${id}/`);
  });
});

describe("web surface: app-only server shell, aliases, static assets", () => {
  test("server root and aliases serve the app shell; landing/demo stay static-demo-only", async () => {
    for (const p of ["/", "/app", "/app/explore", "/app/publish", "/app/v/anything", "/explore", "/login", "/publish"]) {
      const shell = await call("GET", p, { headers: { accept: "text/html,*/*" } });
      expect({ p, status: shell.status }).toEqual({ p, status: 200 });
      expect(shell.headers.get("content-type")).toContain("text/html");
      expect(shell.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(shell.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(shell.headers.get("content-security-policy")).toContain("frame-src 'self'");
      expect(shell.headers.get("x-frame-options")).toBe("DENY");
      // same-origin keeps browsers sending a real Origin on the login/logout form POSTs
      expect(shell.headers.get("referrer-policy")).toBe("same-origin");
      expect(shell.text).toContain('src="/app/main.js"');
      expect(shell.text).not.toContain("/landing.js");
      expect(shell.text).not.toContain("Lifecycle");
    }
    expect((await call("GET", "/app/main.js")).headers.get("content-type")).toContain("javascript");
    expect((await call("GET", "/app/app.css")).headers.get("content-type")).toContain("text/css");
    expect((await call("GET", "/llms.txt")).text).toContain("vitrine");
    expect((await call("GET", "/nope")).status).toBe(404);
    // Landing page and seeded demo artifacts are only in the static demo worker, never live.
    for (const p of ["/landing.js", "/landing.css", "/demo/a/tide-chart/index.html", "/demo/a/vitrine-in-vitrine/index.html"]) {
      expect({ p, status: (await call("GET", p)).status }).toEqual({ p, status: 404 });
    }
  });
});

describe("MCP (real client over streamable HTTP)", () => {
  test("rejects missing bearer", async () => {
    const r = await call("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("Bearer");
  });

  test("tools/list + publish + edit + read + kv + versions", async () => {
    const client = new Client({ name: "vitrine-e2e", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${main.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${alice}` } } }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "delete_artifact",
        "edit",
        "get_artifact",
        "guide",
        "kv_delete",
        "kv_get",
        "kv_incr",
        "kv_list",
        "kv_set",
        "list_artifacts",
        "list_versions",
        "publish",
        "read_artifact",
        "rollback",
        "set_visibility",
      ].sort(),
    );
    const parse = (r: any) => JSON.parse(r.content[0].text);
    const pub = await client.callTool({
      name: "publish",
      arguments: { title: "Via MCP", files: [{ path: "index.html", content: "<h1>mcp</h1>" }] },
    });
    expect(pub.isError).toBeFalsy();
    const { artifact, version, urls } = parse(pub);
    expect(artifact.owner).toBe(ALICE);
    expect(urls.viewer).toBe(`${main.url}/v/${artifact.id}`);
    expect(version.files).toBeUndefined();
    // descriptions stay short; shared rules live in the server instructions
    for (const t of tools) expect(t.description!.length).toBeLessThan(450);
    expect(tools.find((t) => t.name === "publish")!.description).toContain("set_visibility");
    expect(client.getInstructions()).toContain("base_version");

    const conflict = await client.callTool({
      name: "edit",
      arguments: { id: artifact.id, base_version: "v_stale", edits: [{ old_text: "mcp", new_text: "MCP" }] },
    });
    expect(conflict.isError).toBe(true);
    expect(parse(conflict)).toMatchObject({ error: "conflict", live_version: artifact.live_version });

    const edit = await client.callTool({
      name: "edit",
      arguments: { id: artifact.id, base_version: artifact.live_version, edits: [{ old_text: "mcp", new_text: "MCP" }] },
    });
    expect(edit.isError).toBeFalsy();
    const v2 = parse(edit).artifact.live_version;

    const read = await client.callTool({ name: "read_artifact", arguments: { id: artifact.id } });
    expect((read.content as any)[0].text).toContain("<h1>MCP</h1>");

    const patch = await client.callTool({
      name: "publish",
      arguments: { id: artifact.id, base_version: v2, files: [{ path: "app.js", content: "1" }], verbose: true },
    });
    expect(patch.isError).toBeFalsy();
    expect(Object.keys(parse(patch).version.files).sort()).toEqual(["app.js", "index.html"]);

    await client.callTool({ name: "kv_set", arguments: { id: artifact.id, key: "k", value: [1, 2] } });
    expect(parse(await client.callTool({ name: "kv_get", arguments: { id: artifact.id, key: "k" } })).value).toEqual([1, 2]);
    expect(parse(await client.callTool({ name: "kv_list", arguments: { id: artifact.id } })).keys).toHaveLength(1);
    expect(parse(await client.callTool({ name: "kv_incr", arguments: { id: artifact.id, key: "n", delta: 3 } })).value).toBe(3);
    expect(parse(await client.callTool({ name: "kv_incr", arguments: { id: artifact.id, key: "n" } })).value).toBe(4);
    await client.callTool({ name: "kv_set", arguments: { id: artifact.id, key: "k", value: "mine", scope: "user" } });
    expect(parse(await client.callTool({ name: "kv_get", arguments: { id: artifact.id, key: "k", scope: "user" } })).value).toBe("mine");
    expect(parse(await client.callTool({ name: "kv_get", arguments: { id: artifact.id, key: "k" } })).value).toEqual([1, 2]);
    expect(parse(await client.callTool({ name: "kv_delete", arguments: { id: artifact.id, key: "k", scope: "user" } })).deleted).toBe(true);

    const versions = parse(await client.callTool({ name: "list_versions", arguments: { id: artifact.id } }));
    expect(versions.versions).toHaveLength(3);
    const vis = parse(await client.callTool({ name: "set_visibility", arguments: { id: artifact.id, visibility: "unlisted" } }));
    expect(vis.visibility).toBe("unlisted");
    const rb = await client.callTool({ name: "rollback", arguments: { id: artifact.id, version: artifact.live_version } });
    expect(rb.isError).toBeFalsy();
    const guide = await client.callTool({ name: "guide", arguments: {} });
    expect((guide.content as any)[0].text).toContain("base_version");
    const del = await client.callTool({ name: "delete_artifact", arguments: { id: artifact.id } });
    expect(parse(del).deleted).toBe(true);
    await client.close();
  });
});
