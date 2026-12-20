import { describe, expect, test } from "bun:test";
import { VitrineApiError, VitrineClient, artifactOf, listOf, nextCursor, urlsOf, versionIdOf } from "../src/index";

describe("normalize", () => {
  test("listOf handles bare arrays and envelopes", () => {
    expect(listOf([1], "x")).toEqual([1]);
    expect(listOf({ artifacts: [1] }, "artifacts")).toEqual([1]);
    expect(listOf({ items: [2] }, "artifacts")).toEqual([2]);
    expect(listOf(null, "x")).toEqual([]);
    expect(nextCursor({ next_cursor: "c" })).toBe("c");
    expect(nextCursor({ next_cursor: null })).toBeUndefined();
  });
  test("artifact/version extraction", () => {
    const env = { artifact: { id: "a", live_version: "v2" }, version: { id: "v2" } };
    expect(artifactOf(env)?.id).toBe("a");
    expect(artifactOf({ id: "b" })?.id).toBe("b");
    expect(versionIdOf(env)).toBe("v2");
    expect(versionIdOf({ id: "a", live_version: "v9" })).toBe("v9");
  });
  test("urlsOf returns only server-provided URLs, never synthesized ones", () => {
    expect(urlsOf({ artifact: { id: "a" } })).toEqual({});
    expect(urlsOf({ artifact: { id: "a" }, urls: { viewer: "V" } }).viewer).toBe("V");
    expect(urlsOf({ id: "a", urls: { viewer: "https://public/v/a" } }).viewer).toBe("https://public/v/a");
  });
});

describe("client", () => {
  const fake = (status: number, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
    }) as unknown as typeof fetch;
    return { f, calls };
  };
  test("builds /api/v1 URLs, sends bearer + JSON", async () => {
    const { f, calls } = fake(200, { artifacts: [] });
    const c = new VitrineClient({ url: "https://h/api/v1/", token: "vt_x", fetch: f });
    await c.listArtifacts({ query: "q", limit: 5 });
    expect(calls[0]!.url).toBe("https://h/api/v1/artifacts?query=q&limit=5");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer vt_x");
    await c.edit("a b", { base_version: "v", edits: [] });
    expect(calls[1]!.url).toBe("https://h/api/v1/artifacts/a%20b/edits");
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ base_version: "v", edits: [] });
    await c.edit("a", { base_version: "v", edits: [] }, { verbose: true });
    expect(calls[2]!.url).toBe("https://h/api/v1/artifacts/a/edits?verbose=1");
  });
  test("storage calls carry scope and incr sends op", async () => {
    const { f, calls } = fake(200, { value: 2 });
    const c = new VitrineClient({ url: "https://h", fetch: f });
    await c.kvIncr("a", "votes/x", 2, { scope: "user" });
    expect(calls[0]!.url).toBe("https://h/api/v1/artifacts/a/kv/votes%2Fx?scope=user");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ op: "incr", delta: 2 });
    await c.kvList("a", "p");
    expect(calls[1]!.url).toBe("https://h/api/v1/artifacts/a/kv?prefix=p");
  });
  test("errors carry status, code and live_version", async () => {
    const { f } = fake(409, { error: "conflict", message: "stale", live_version: "v7" });
    const err = await new VitrineClient({ url: "https://h", fetch: f }).publishVersion("a", { base_version: "v1", files: [], mode: "patch" }).catch((e) => e);
    expect(err).toBeInstanceOf(VitrineApiError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("conflict");
    expect(err.liveVersion).toBe("v7");
  });
  test("network failure becomes status 0", async () => {
    const f = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const err = await new VitrineClient({ url: "https://h", fetch: f }).getArtifact("a").catch((e) => e);
    expect(err.status).toBe(0);
    expect(err.code).toBe("network");
  });
  test("guide accepts markdown or JSON", async () => {
    expect(await new VitrineClient({ url: "https://h", fetch: fake(200, "# G", { "content-type": "text/markdown" }).f }).guide()).toBe("# G");
    expect(await new VitrineClient({ url: "https://h", fetch: fake(200, { content: "# J" }).f }).guide("t")).toBe("# J");
  });
});
