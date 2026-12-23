// Real browser (Playwright/Chromium) against real workerd: the storage bridge inside the /v/<id> viewer.
// Covers viewer identity, scopes, incr, structured errors, and the per-load nonce that refuses
// pages reached by navigating inside the frame.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Browser, type BrowserContext, type Frame, type Page, chromium } from "playwright";
import { type Server, startServer, started } from "./harness";

const BOOT = "vt_test_bootstrap_" + crypto.randomUUID().replace(/-/g, "");
let srv: Server;
let browser: Browser;
let bob = "";
let artA = "";
let artB = "";

async function api(method: string, path: string, body?: unknown, token = BOOT) {
  const res = await fetch(srv.url + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as Record<string, any>;
}

const html = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;

beforeAll(async () => {
  srv = await startServer({ BOOTSTRAP_TOKEN: BOOT });
  bob = (await api("POST", "/api/v1/tokens", { name: "bob", principal: "bob" })).token;
  const b = await api("POST", "/api/v1/artifacts", { title: "B", visibility: "unlisted", files: [{ path: "index.html", content: html("<p>B</p>") }] });
  artB = b.artifact.id;
  const a = await api("POST", "/api/v1/artifacts", {
    title: "A",
    visibility: "unlisted",
    files: [{ path: "index.html", content: html(`<p>A</p><a id="go" href="/a/${artB}/live/">to B</a>`) }],
  });
  artA = a.artifact.id;
  await api("PUT", `/api/v1/artifacts/${artA}/kv/secret`, { value: "A-only" });
  browser = await chromium.launch();
}, 90_000);

afterAll(async () => {
  await browser?.close();
  await Promise.all(started.map((s) => s.stop()));
});

async function openViewer(ctx: BrowserContext, id: string): Promise<{ page: Page; frame: Frame }> {
  const page = await ctx.newPage();
  await page.goto(`${srv.url}/v/${id}`);
  const deadline = Date.now() + 10_000;
  for (;;) {
    const frame = page.frames().find((f) => f.url().includes(`/a/${id}/`));
    if (frame) {
      await frame.waitForLoadState("load");
      return { page, frame };
    }
    if (Date.now() > deadline) throw new Error("artifact frame did not load");
    await page.waitForTimeout(50);
  }
}

/** Runs a storage call inside the frame; returns {ok, value} or {ok:false, code}. */
const inFrame = (frame: Frame, js: string) =>
  frame.evaluate(`(async()=>{try{return {ok:true,value:await (async()=>{${js}})()}}catch(e){return {ok:false,code:e.code,message:e.message}}})()`) as Promise<{
    ok: boolean;
    value?: any;
    code?: string;
  }>;

describe("storage bridge in the viewer", () => {
  test("identified viewer: viewer info, shared + user scopes, incr", async () => {
    const ctx = await browser.newContext();
    await ctx.request.post(`${srv.url}/login`, { form: { token: bob }, headers: { origin: srv.url } });
    const { frame } = await openViewer(ctx, artA);
    expect((await inFrame(frame, "await vitrine.ready; return vitrine.viewer")).value).toEqual({
      id: "bob",
      isOwner: false,
      canWrite: true,
      available: true,
    });
    expect((await inFrame(frame, 'return vitrine.storage.get("secret")')).value).toBe("A-only");
    expect((await inFrame(frame, 'return vitrine.storage.incr("votes")')).value).toBe(1);
    expect((await inFrame(frame, 'return vitrine.storage.incr("votes", 4)')).value).toBe(5);
    await inFrame(frame, 'return vitrine.storage.set("pick", "red", {scope: "user"})');
    expect((await inFrame(frame, 'return vitrine.storage.get("pick", {scope: "user"})')).value).toBe("red");
    expect((await inFrame(frame, 'return vitrine.storage.get("pick")')).value).toBeNull();
    expect((await inFrame(frame, 'return vitrine.storage.list({scope: "user"})')).value).toEqual(["pick"]);
    expect((await inFrame(frame, 'return vitrine.storage.incr("secret")')).code).toBe("not_a_number");
    expect((await inFrame(frame, 'return vitrine.storage.set("big", "x".repeat(70000))')).code).toBe("too_large");
    expect((await inFrame(frame, 'return vitrine.storage.get("x", {scope: "nope"})')).code).toBe("invalid");
    const server = await api("GET", `/api/v1/artifacts/${artA}/kv/votes`);
    expect(server.value).toBe(5);
    await ctx.close();
  });

  test("anonymous viewer: reads shared, writes are read_only, no user scope", async () => {
    const ctx = await browser.newContext();
    const { frame } = await openViewer(ctx, artA);
    expect((await inFrame(frame, "return vitrine.ready")).value).toEqual({ id: null, isOwner: false, canWrite: false, available: true });
    expect((await inFrame(frame, 'return vitrine.storage.get("secret")')).value).toBe("A-only");
    expect((await inFrame(frame, 'return vitrine.storage.set("secret", "pwned")')).code).toBe("read_only");
    expect((await inFrame(frame, 'return vitrine.storage.incr("votes")')).code).toBe("read_only");
    expect((await inFrame(frame, 'return vitrine.storage.get("pick", {scope: "user"})')).code).toBe("unauthorized");
    await ctx.close();
  });

  test("a page reached by navigating inside the frame cannot use the first artifact's storage", async () => {
    const ctx = await browser.newContext();
    await ctx.request.post(`${srv.url}/login`, { form: { token: BOOT }, headers: { origin: srv.url } }); // owner (admin) of A
    const { page, frame } = await openViewer(ctx, artA);
    const leaked = new URL(frame.url()).searchParams.get("vn")!;
    expect(leaked).toMatch(/^[\w-]{22}\.\d+\.[\w-]{32}$/); // viewer-minted, HMAC-bound to A's version
    expect((await inFrame(frame, 'return vitrine.storage.get("secret")')).value).toBe("A-only");

    await frame.click("#go");
    let b: Frame | undefined;
    for (let i = 0; i < 200 && !b; i++) {
      b = page.frames().find((f) => f.url().includes(`/a/${artB}/`));
      if (!b) await page.waitForTimeout(50);
    }
    expect(b).toBeDefined();
    await b!.waitForLoadState("load");
    // B has no nonce: the bridge knows it is not the viewer-loaded page.
    expect((await inFrame(b!, "return vitrine.ready")).value).toMatchObject({ available: false, id: null });
    expect((await inFrame(b!, 'return vitrine.storage.get("secret")')).code).toBe("unavailable");
    // Even a forged message replaying A's (now rotated) nonce is refused by the viewer.
    const forged = await b!.evaluate(
      (nonce) =>
        new Promise((resolve) => {
          addEventListener("message", (e) => e.data?.id === "forged" && resolve(e.data));
          parent.postMessage({ vitrine: 1, nonce, id: "forged", op: "get", key: "secret" }, "*");
          setTimeout(() => resolve("no reply"), 3000);
        }),
      leaked,
    );
    expect(forged).toMatchObject({ ok: false, code: "forbidden" });
    expect(JSON.stringify(forged)).not.toContain("A-only");
    await ctx.close();
  });

  test("opened raw (outside the viewer) the bridge reports unavailable", async () => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`${srv.url}/a/${artA}/live/`);
    expect(await page.evaluate("vitrine.ready.then(v => v.available)")).toBe(false);
    expect(await page.evaluate('vitrine.storage.get("secret").catch(e => e.code)')).toBe("unavailable");
    await ctx.close();
  });
});

describe("a HoloRune world in the viewer", () => {
  test("a world published alone plays in the shared player", async () => {
    const content = await Bun.file(new URL("bubble-sort.holorune.json", import.meta.url)).text();
    const made = await api("POST", "/api/v1/artifacts", { visibility: "unlisted", files: [{ path: "bubble-sort.json", content }] });
    expect(made.artifact.title).toBe("bubble-sort");
    const ctx = await browser.newContext();
    const { frame } = await openViewer(ctx, made.artifact.id);
    await frame.waitForFunction("document.querySelector('.label:not([hidden])') || !document.querySelector('#error')?.hidden", undefined, { timeout: 15_000 });
    const seen = await frame.evaluate(`({
      error: document.querySelector("#error").textContent,
      labels: [...document.querySelectorAll(".label:not([hidden])")].map((l) => Number(l.textContent)).sort((a, b) => a - b),
    })`);
    expect(seen).toEqual({ error: "", labels: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
    await ctx.close();
  }, 30_000);
});
