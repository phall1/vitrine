// Full CLI flow against an in-memory mock of SPEC's HTTP API (always runs).
import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { MOCK_PUBLIC_ORIGIN, MOCK_TOKEN, startMockServer } from "./mock-server";
import { inProcessRunner, processRunner, tmp } from "./helpers";
import { fullFlow } from "./flow";
import { configPath, readConfig } from "../src/config";

const mock = startMockServer();
afterAll(() => mock.stop());
const env = { VITRINE_URL: mock.url, VITRINE_TOKEN: MOCK_TOKEN };

describe("cli against mock server", () => {
  test("full flow (in-process)", async () => {
    await fullFlow(inProcessRunner(env));
  });

  test("full flow (subprocess, real binary entry)", async () => {
    await fullFlow(processRunner(env));
  }, 30_000);

  test("help and usage errors", async () => {
    const cli = inProcessRunner({});
    const h = await cli(["--help"]);
    expect(h.code).toBe(0);
    expect(h.stdout).toContain("Exit codes");
    for (const c of ["publish", "edit", "ls", "get", "cat", "pull", "share", "versions", "rollback", "rm", "guide", "token", "kv", "login"]) {
      const r = await cli([c, "--help"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`Usage: vitrine ${c}`);
    }
    expect((await cli(["help", "edit"])).stdout).toContain("Usage: vitrine edit");
    expect((await cli(["--version"])).stdout).toMatch(/^\d+\.\d+\.\d+/);
    expect((await cli(["nope"])).code).toBe(2);
    expect((await cli(["get"])).code).toBe(2);
    expect((await cli(["get", "a", "b"])).code).toBe(2);
    expect((await cli(["ls", "--bogus"])).code).toBe(2);
  });

  test("missing config is an auth error (exit 4)", async () => {
    const r = await inProcessRunner({})(["ls", "--json"]);
    expect(r.code).toBe(4);
    expect(r.json.exit_code).toBe(4);
  });

  test("publish argument validation", async () => {
    const cli = inProcessRunner(env);
    const dir = tmp();
    writeFileSync(join(dir, "a.css"), "x");
    expect((await cli(["publish", dir])).code).toBe(2); // no index.html
    writeFileSync(join(dir, "data.json"), '{"format":"other"}');
    expect((await cli(["publish", join(dir, "data.json")])).code).toBe(2);
    writeFileSync(join(dir, "world.json"), '{"format":"holorune.world/1","world":{}}');
    expect((await cli(["publish", join(dir, "world.json")])).code).toBe(0); // the server adds its page
    expect((await cli(["publish", join(dir, "a.css"), "--base", "v"])).code).toBe(2); // --base without --id
    const r = await cli(["publish", join(dir, "a.css"), "--id", "x", "--base", "v", "--mode", "weird"]);
    expect(r.code).toBe(2);
    expect((await cli(["edit", "x", "--base", "v", "--old", "a"])).code).toBe(2); // unpaired
  });

  test("a missing --base names the live version and the command to retry", async () => {
    const cli = inProcessRunner(env);
    const page = join(tmp(), "page.html");
    writeFileSync(page, "<h1>a</h1>");
    const { artifact, version } = (await cli(["publish", page, "--json"])).json;
    const pub = await cli(["publish", page, "--id", artifact.id]);
    expect(pub.code).toBe(2);
    expect(pub.stderr).toContain(`vitrine publish ${page} --id ${artifact.id} --base ${version.id}`);
    const about = join(tmp(), "about us.html");
    writeFileSync(about, "<p>");
    const kept = ["publish", about, "--id", artifact.id, "--path", "about.html", "--label", "it's new"];
    expect((await cli(kept)).stderr).toContain(`vitrine publish '${about}' --id ${artifact.id} --path=about.html --label='it'\\''s new' --base ${version.id}`);
    expect((await cli([...kept, "--base", "v_stale"])).stderr).toContain("--path=about.html --label=");
    const edit = await cli(["edit", artifact.id, "--old", "a", "--new", "b"]);
    expect(edit.code).toBe(2);
    expect(edit.stderr).toContain(`--base ${version.id}`);
    expect((await cli([...kept, "--base", version.id])).stdout).toMatch(/Next update: .* --path=about\.html --base/);
    expect((await cli(["publish", page, "--id", "nope"])).stderr).toContain("no such artifact");
  });

  test("conflict output names the live version and a retry command", async () => {
    const cli = inProcessRunner(env);
    const dir = tmp();
    writeFileSync(join(dir, "index.html"), "<h1>a</h1>");
    const c = await cli(["publish", dir, "--json"]);
    const id = c.json.artifact.id;
    const live = c.json.version.id;
    const r = await cli(["publish", dir, "--id", id, "--base", "v_stale"]);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain(`live version is ${live}`);
    expect(r.stderr).toContain(`--base ${live}`);
  });

  test("login verifies and stores config; bad token exits 4 and stores nothing", async () => {
    const home = tmp();
    const cli = inProcessRunner({ HOME: home });
    const bad = await cli(["login", "--url", mock.url, "--token", "vt_bad"]);
    expect(bad.code).toBe(4);
    expect(readConfig(configPath({ HOME: home }))).toEqual({});
    const ok = await cli(["login", "--url", mock.url + "/", "--token", MOCK_TOKEN]);
    expect(ok.code).toBe(0);
    expect(readConfig(configPath({ HOME: home }))).toEqual({ url: mock.url, token: MOCK_TOKEN });
    expect((await cli(["ls"])).code).toBe(0); // uses stored config
  });

  test("a saved token goes only to the server it was saved with", async () => {
    const seen: (string | null)[] = [];
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (seen.push(r.headers.get("authorization")), Response.json({ error: "x", message: "x" }, { status: 500 })) });
    try {
      const cli = inProcessRunner({ HOME: tmp() });
      await cli(["login", "--url", "http://saved.example", "--token", "vt_saved", "--no-verify"]);
      const url = `http://127.0.0.1:${other.port}`;
      expect((await cli(["login", "--start", "--url", url])).code).not.toBe(0);
      expect((await cli(["ls", "--url", url])).code).toBe(4);
      expect(seen).toEqual([null]);
    } finally {
      await other.stop(true);
    }
  });

  test("login --finish needs a waiting login; login needs a server", async () => {
    const cli = inProcessRunner({ HOME: tmp() });
    const nothing = await cli(["login", "--finish"]);
    expect(nothing.code).toBe(2);
    expect(nothing.stderr).toContain("login --start");
    expect((await cli(["login"])).code).toBe(2);
  });

  test("token create prints the secret", async () => {
    const r = await inProcessRunner(env)(["token", "create", "ci-bot"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("vt_new");
  });

  test("prints server-provided URLs (public origin), never ones built from --url", async () => {
    const cli = inProcessRunner(env);
    const dir = tmp();
    writeFileSync(join(dir, "index.html"), "<h1>a</h1>");
    const c = await cli(["publish", dir]);
    expect(c.code).toBe(0);
    const id = /\(([0-9a-f-]{36})\)/.exec(c.stdout)![1]!;
    expect(c.stdout).toContain(`viewer:  ${MOCK_PUBLIC_ORIGIN}/v/${id}`);
    expect(c.stdout).toContain(`raw:     ${MOCK_PUBLIC_ORIGIN}/a/${id}/live/`);
    const outputs = [c, await cli(["get", id]), await cli(["share", id, "unlisted"]), await cli(["rollback", id, (await cli(["get", id, "--json"])).json.live_version])];
    for (const r of outputs) {
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`${MOCK_PUBLIC_ORIGIN}/v/${id}`);
      expect(r.stdout).not.toContain(mock.url);
    }
  });

  test("share/rollback without --base fetch the live version and say so", async () => {
    const cli = inProcessRunner(env);
    const dir = tmp();
    writeFileSync(join(dir, "index.html"), "<h1>a</h1>");
    const c = await cli(["publish", dir, "--json"]);
    const id = c.json.artifact.id;
    const live = c.json.version.id;
    const sh = await cli(["share", id, "public"]);
    expect(sh.stderr).toContain(`no --base given; using live version ${live}`);
    const rb = await cli(["rollback", id, live, "--base", live]);
    expect(rb.code).toBe(0);
    expect(rb.stderr).not.toContain("no --base given");
    expect((await cli(["share", id, "private", "--json"])).stderr).toBe("");
  });

  test("compact by default; --verbose returns the manifest", async () => {
    const cli = inProcessRunner(env);
    const dir = tmp();
    writeFileSync(join(dir, "index.html"), "<h1>a</h1>");
    const c = await cli(["publish", dir, "--json"]);
    expect(c.json.version.file_count).toBe(1);
    expect(c.json.version.files).toBeUndefined();
    expect(c.json.artifact.urls).toBeUndefined();
    const v = await cli(["edit", c.json.artifact.id, "--base", c.json.version.id, "--old", "a", "--new", "b", "--json", "--verbose"]);
    expect(Object.keys(v.json.version.files)).toEqual(["index.html"]);
  });

  test("kv scopes and incr", async () => {
    const cli = inProcessRunner(env);
    const dir = tmp();
    writeFileSync(join(dir, "index.html"), "<h1>a</h1>");
    const id = (await cli(["publish", dir, "--json"])).json.artifact.id;
    expect((await cli(["kv", "incr", id, "votes"])).stdout.trim()).toBe("1");
    expect((await cli(["kv", "incr", id, "votes", "5"])).stdout.trim()).toBe("6");
    expect((await cli(["kv", "incr", id, "votes", "x"])).code).toBe(2);
    expect((await cli(["kv", "set", id, "pick", "red", "--scope", "user"])).code).toBe(0);
    expect((await cli(["kv", "get", id, "pick", "--scope", "user"])).stdout.trim()).toBe("red");
    expect((await cli(["kv", "get", id, "pick"])).code).toBe(1);
    expect((await cli(["kv", "ls", id, "--scope", "user"])).stdout.trim()).toBe("pick");
    expect((await cli(["kv", "ls", id, "--scope", "everyone"])).code).toBe(2);
  });
});
