// End-to-end CLI scenario shared by the mock-server test and the real-server e2e test.
import { expect } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG, makeSite, tmp, type Runner } from "./helpers";

export async function fullFlow(cli: Runner, log: (s: string) => void = () => {}) {
  const site = makeSite();
  const step = async (name: string, args: string[], opts?: Parameters<Runner>[1]) => {
    const r = await cli(args, opts);
    log(`${name}: exit ${r.code}${r.code ? ` ${r.stdout || r.stderr}` : ""}`);
    return r;
  };

  // guide (no auth required by CLI; server may require it)
  const g = await step("guide", ["guide"]);
  expect(g.code).toBe(0);
  expect(g.stdout.length).toBeGreaterThan(0);

  // create from a directory
  const created = await step("publish dir", ["publish", site, "--json", "--label", "first"]);
  expect(created.code).toBe(0);
  const id: string = created.json.artifact?.id ?? created.json.id;
  const v1: string = created.json.version?.id ?? created.json.artifact?.live_version;
  expect(id).toBeTruthy();
  expect(v1).toBeTruthy();
  expect(created.json.artifact?.title ?? created.json.title).toBe("CLI test page");

  try {
    // get
    const got = await step("get", ["get", id, "--json"]);
    expect(got.code).toBe(0);
    expect((got.json.artifact ?? got.json).live_version).toBe(v1);
    const gotHuman = await step("get human", ["get", id]);
    expect(gotHuman.stdout).toContain(`/v/${id}`);

    // cat (text + binary)
    const html = await step("cat", ["cat", id]);
    expect(html.code).toBe(0);
    expect(html.stdout).toContain("<h1>Hello</h1>");
    const png = await step("cat png", ["cat", id, "img/dot.png"]);
    expect(png.code).toBe(0);
    expect(Buffer.from(png.bytes).equals(Buffer.from(PNG))).toBe(true);

    // edit
    const edited = await step("edit", ["edit", id, "--base", v1, "--old", "<h1>Hello</h1>", "--new", "<h1>Hello, edited</h1>", "--json"]);
    expect(edited.code).toBe(0);
    const v2: string = edited.json.version?.id ?? edited.json.artifact?.live_version;
    expect(v2).not.toBe(v1);
    expect((await cli(["cat", id])).stdout).toContain("Hello, edited");

    // edit that does not match -> 422 -> exit 1, nothing published
    const bad = await step("edit nomatch", ["edit", id, "--base", v2, "--old", "NOT THERE", "--new", "x", "--json"]);
    expect(bad.code).toBe(1);
    expect(bad.json.status).toBe(422);

    // edits via stdin JSON
    const viaStdin = await step("edit stdin", ["edit", id, "--base", v2, "--edits", "-", "--json"], {
      stdin: JSON.stringify([{ old_text: "color: #222", new_text: "color: #333" }]),
      env: {},
    });
    // path is index.html by default; css edit needs path -> expect 422 here, then redo with --path
    expect(viaStdin.code).toBe(1);
    const viaStdin2 = await step("edit stdin path", ["edit", id, "--base", v2, "--path", "css/site.css", "--edits", "-", "--json"], {
      stdin: JSON.stringify([{ old_text: "color: #222", new_text: "color: #333" }]),
    });
    expect(viaStdin2.code).toBe(0);
    const v3: string = viaStdin2.json.version?.id ?? viaStdin2.json.artifact?.live_version;

    // conflict: stale base -> exit 3 with live version
    const conflict = await step("conflict", ["edit", id, "--base", v1, "--old", "edited", "--new", "x"]);
    expect(conflict.code).toBe(3);
    expect(conflict.stderr).toContain(v3);
    const conflictJson = await step("conflict json", ["publish", site, "--id", id, "--base", v1, "--json"]);
    expect(conflictJson.code).toBe(3);
    expect(conflictJson.json.live_version).toBe(v3);
    expect(conflictJson.json.error).toBe("conflict");

    // publish single file as patch (keeps other files)
    const single = join(tmp(), "page.html");
    writeFileSync(single, "<!doctype html><title>v4</title><h1>Single</h1>");
    const patched = await step("publish file patch", ["publish", single, "--id", id, "--base", v3, "--json"]);
    expect(patched.code).toBe(0);
    const v4: string = patched.json.version?.id ?? patched.json.artifact?.live_version;
    expect((await cli(["cat", id, "css/site.css"])).stdout).toContain("#333");

    // versions
    const vers = await step("versions", ["versions", id, "--json"]);
    expect(vers.code).toBe(0);
    const vlist = Array.isArray(vers.json) ? vers.json : (vers.json.versions ?? vers.json.items);
    expect(vlist.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([v1, v2, v3, v4]));

    // rollback to v1 (base fetched automatically)
    const rb = await step("rollback", ["rollback", id, v1, "--json"]);
    expect(rb.code).toBe(0);
    expect((await cli(["cat", id])).stdout).toContain("<h1>Hello</h1>");

    // pull: every file, binary intact, dotfiles never uploaded
    const out = tmp();
    const pulled = await step("pull", ["pull", id, out, "--json"]);
    expect(pulled.code).toBe(0);
    expect(readdirSync(out).sort()).toEqual(["css", "img", "index.html"]);
    expect(Buffer.from(readFileSync(join(out, "img", "dot.png"))).equals(Buffer.from(PNG))).toBe(true);

    // share
    const sh = await step("share", ["share", id, "unlisted", "--json"]);
    expect(sh.code).toBe(0);
    const after = await cli(["get", id, "--json"]);
    expect((after.json.artifact ?? after.json).visibility).toBe("unlisted");
    expect((await step("share bad", ["share", id, "secret"])).code).toBe(2);

    // kv
    expect((await step("kv set", ["kv", "set", id, "score", '{"n":42}'])).code).toBe(0);
    const kg = await step("kv get", ["kv", "get", id, "score"]);
    expect(kg.code).toBe(0);
    expect(JSON.parse(kg.stdout)).toEqual({ n: 42 });
    const kl = await step("kv ls", ["kv", "ls", id]);
    expect(kl.stdout).toContain("score");
    expect((await step("kv rm", ["kv", "rm", id, "score"])).code).toBe(0);

    // ls
    const listed = await step("ls", ["ls", "--json"]);
    expect(listed.code).toBe(0);
    const items = Array.isArray(listed.json) ? listed.json : (listed.json.artifacts ?? listed.json.items);
    expect(items.some((a: { id: string }) => a.id === id)).toBe(true);

    // bad token -> exit 4
    const unauth = await step("bad token", ["ls", "--token", "vt_wrong"]);
    expect(unauth.code).toBe(4);
  } finally {
    const del = await step("rm", ["rm", id]);
    expect(del.code).toBe(0);
  }
  const gone = await step("get deleted", ["get", id]);
  expect(gone.code).toBe(1);
}
