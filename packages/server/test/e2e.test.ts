// End-to-end: real workerd via wrangler dev, real HTTP, real MCP client.
// create → edit → conflict → rollback → visibility → KV → isolation headers → MCP.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type Server, freePort, startServer, started } from "./harness";

const BOOT = "vt_test_bootstrap_" + crypto.randomUUID().replace(/-/g, "");
const SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";

let main: Server;
let split: Server;
let alice = "";
let bob = "";

type Json = Record<string, any>;

async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; base?: string } = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch((opts.base ?? main.url) + path, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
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
  const splitPort = await freePort();
  [main, split] = await Promise.all([
    startServer({ BOOTSTRAP_TOKEN: BOOT, TRUST_TAILSCALE_HEADERS: "1" }),
    startServer({ BOOTSTRAP_TOKEN: BOOT, CONTENT_ORIGIN: `http://localhost:${splitPort}`, APP_ORIGIN: `http://127.0.0.1:${splitPort}` }, splitPort),
  ]);
  for (const who of ["alice", "bob"]) {
    const r = await call("POST", "/api/v1/tokens", { token: BOOT, body: { name: `${who}-laptop`, principal: who } });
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
    expect(me.json).toMatchObject({ principal: "alice", admin: false });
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
    expect(r.json.artifact).toMatchObject({ title: "Lifecycle", icon: "chart", owner: "alice", visibility: "private" });
    expect(Object.keys(r.json.version.files).sort()).toEqual(["img/dot.png", "index.html", "style.css"]);
    expect(r.json.version.files["img/dot.png"]).toMatchObject({ size: 8, content_type: "image/png" });
    expect(r.json.urls.viewer).toBe(`${main.url}/v/${id}`);
    expect(r.json.urls.preview).toContain(`/a/${id}/${v1}~`);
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
    const r = await call("POST", `/api/v1/artifacts/${id}/versions`, {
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
    const r = await call("POST", `/api/v1/artifacts/${id}/versions`, {
      token: alice,
      body: { base_version: live, remove: ["extra.txt"] },
    });
    expect(r.status).toBe(201);
    expect(Object.keys(r.json.version.files)).not.toContain("extra.txt");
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
    expect((await call("GET", "/explore")).text).toContain("Lifecycle");
    expect((await call("GET", "/api/v1/artifacts?query=Lifecy", { token: alice })).json.artifacts).toHaveLength(1);
    expect((await call("GET", "/api/v1/artifacts", { token: bob })).json.artifacts).toHaveLength(0);
  });

  test("KV: owner writes, viewers read, limits", async () => {
    const put = await call("PUT", `/api/v1/artifacts/${id}/kv/score`, { token: alice, body: { value: { n: 1, tags: ["a"] } } });
    expect(put.status).toBe(200);
    await call("PUT", `/api/v1/artifacts/${id}/kv/scores%2Fbob`, { token: alice, body: { value: 7 } });
    expect((await call("GET", `/api/v1/artifacts/${id}/kv/score`)).json.value).toEqual({ n: 1, tags: ["a"] });
    expect((await call("GET", `/api/v1/artifacts/${id}/kv/scores%2Fbob`)).json.value).toBe(7);
    const list = await call("GET", `/api/v1/artifacts/${id}/kv?prefix=scores`);
    expect(list.json.keys.map((k: Json) => k.key)).toEqual(["scores/bob"]);
    expect((await call("PUT", `/api/v1/artifacts/${id}/kv/score`, { body: { value: 2 } })).status).toBe(401);
    expect((await call("PUT", `/api/v1/artifacts/${id}/kv/score`, { token: bob, body: { value: 2 } })).status).toBe(403);
    const big = await call("PUT", `/api/v1/artifacts/${id}/kv/big`, { token: alice, body: { value: "x".repeat(70_000) } });
    expect(big.status).toBe(413);
    expect((await call("DELETE", `/api/v1/artifacts/${id}/kv/score`, { token: alice })).json.deleted).toBe(true);
    expect((await call("GET", `/api/v1/artifacts/${id}/kv/score`)).status).toBe(404);
    expect((await call("GET", `/api/v1/artifacts/${id}/kv/score?optional=1`)).json).toMatchObject({ value: null, found: false });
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
    const css = await call("GET", `/a/${id}/${v1}/style.css`);
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(css.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
    expect(css.headers.get("cache-control")).toContain("immutable");
    expect((await call("GET", `/a/${id}/${v1}`)).status).toBe(301);
    // content never honors credentials, even the owner's
    await call("PATCH", `/api/v1/artifacts/${id}`, { token: alice, body: { visibility: "private" } });
    expect((await call("GET", `/a/${id}/live/`, { token: alice })).status).toBe(404);
  });

  test("viewer page embeds a sandboxed iframe without allow-same-origin", async () => {
    const r = await call("GET", `/v/${id}`, { headers: { "tailscale-user-login": "alice" } });
    expect(r.status).toBe(200);
    expect(r.text).toContain(`sandbox="${SANDBOX_CSP.replace("sandbox ", "")}"`);
    expect(r.text).not.toContain("allow-same-origin");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
    expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(r.text).toMatch(new RegExp(`/a/${id}/v_[0-9A-Z]{26}~\\d+~`));
  });

  test("ambient (Tailscale) credentials need same-origin for writes", async () => {
    const ts = { "tailscale-user-login": "alice" };
    const files = [{ path: "index.html", content: "<p>ts</p>" }];
    const noOrigin = await call("POST", "/api/v1/artifacts", { headers: ts, body: { files } });
    expect(noOrigin.status).toBe(403);
    const nullOrigin = await call("POST", "/api/v1/artifacts", { headers: { ...ts, origin: "null" }, body: { files } });
    expect(nullOrigin.status).toBe(403);
    const same = await call("POST", "/api/v1/artifacts", { headers: { ...ts, origin: main.url }, body: { files } });
    expect(same.status).toBe(201);
    expect(same.json.artifact.owner).toBe("alice");
    expect((await call("GET", "/", { headers: ts })).text).toContain("Lifecycle");
  });

  test("delete is soft and hides everything", async () => {
    expect((await call("DELETE", `/api/v1/artifacts/${id}`, { token: bob })).status).toBe(404);
    expect((await call("DELETE", `/api/v1/artifacts/${id}`, { token: alice })).json).toEqual({ deleted: true, id });
    expect((await call("GET", `/api/v1/artifacts/${id}`, { token: alice })).status).toBe(404);
    expect((await call("GET", `/a/${id}/live/`)).status).toBe(404);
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
    expect(Object.keys(j.version.files).sort()).toEqual(["css/a.css", "index.html"]);
  });
});

describe("docs endpoints", () => {
  test("guide and openapi", async () => {
    const g = await call("GET", "/api/v1/guide");
    expect(g.headers.get("content-type")).toContain("text/markdown");
    expect(g.text).toContain("base_version");
    const t = await call("GET", "/api/v1/guide?topic=concurrency");
    expect(t.status).toBe(200);
    expect(t.text.startsWith("## ")).toBe(true);
    expect((await call("GET", "/api/v1/guide?topic=nope")).json.error).toBe("unknown_topic");
    const o = await call("GET", "/api/v1/openapi.json");
    expect(o.json.openapi).toBe("3.1.0");
    expect(Object.keys(o.json.paths)).toContain("/artifacts/{id}/edits");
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
    const viewer = await call("GET", `/v/${id}`, { base: appBase });
    expect(viewer.text).toContain(`src="${contentBase}/a/${id}/`);
    expect(viewer.headers.get("content-security-policy")).toContain(`frame-src ${contentBase}`);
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
        "kv_get",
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
    const { artifact } = parse(pub);
    expect(artifact.owner).toBe("alice");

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
      arguments: { id: artifact.id, base_version: v2, files: [{ path: "app.js", content: "1" }] },
    });
    expect(patch.isError).toBeFalsy();

    await client.callTool({ name: "kv_set", arguments: { id: artifact.id, key: "k", value: [1, 2] } });
    expect(parse(await client.callTool({ name: "kv_get", arguments: { id: artifact.id, key: "k" } })).value).toEqual([1, 2]);
    expect(parse(await client.callTool({ name: "kv_list", arguments: { id: artifact.id } })).keys).toHaveLength(1);

    const versions = parse(await client.callTool({ name: "list_versions", arguments: { id: artifact.id } }));
    expect(versions.versions).toHaveLength(3);
    const vis = parse(await client.callTool({ name: "set_visibility", arguments: { id: artifact.id, visibility: "unlisted" } }));
    expect(vis.visibility).toBe("unlisted");
    const rb = await client.callTool({
      name: "rollback",
      arguments: { id: artifact.id, version: artifact.live_version, base_version: versions.live_version },
    });
    expect(rb.isError).toBeFalsy();
    const guide = await client.callTool({ name: "guide", arguments: {} });
    expect((guide.content as any)[0].text).toContain("base_version");
    const del = await client.callTool({ name: "delete_artifact", arguments: { id: artifact.id } });
    expect(parse(del).deleted).toBe(true);
    await client.close();
  });
});
