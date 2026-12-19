import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VitrineApiError } from "@vitrine/shared";
import { parseCommandArgs, splitCommand } from "../src/args";
import { collect, encodeFile, htmlTitle, isText, listDir, singleFileTarget } from "../src/files";
import { configPath, resolveConfig, writeConfig } from "../src/config";
import { AuthError, UsageError, exitCodeFor } from "../src/errors";
import { fileEntries, parseEditsFile, safeJoin } from "../src/commands";
import { PNG, makeSite, tmp } from "./helpers";

describe("splitCommand", () => {
  test("finds the command after global flags", () => {
    expect(splitCommand(["--json", "--url", "http://x", "ls", "-q", "a"])).toEqual({
      command: "ls",
      rest: ["--json", "--url", "http://x", "-q", "a"],
    });
  });
  test("no command", () => {
    expect(splitCommand(["--help"])).toEqual({ command: undefined, rest: ["--help"] });
    expect(splitCommand([])).toEqual({ command: undefined, rest: [] });
  });
  test("--url=value form", () => {
    expect(splitCommand(["--url=http://x", "get", "id"]).command).toBe("get");
  });
});

describe("parseCommandArgs", () => {
  const opts = {
    old: { type: "string", multiple: true, desc: "" },
    new: { type: "string", multiple: true, desc: "" },
    base: { type: "string", desc: "" },
  } as const;
  test("repeatable pairs and globals", () => {
    const r = parseCommandArgs(opts, ["abc", "--old", "a", "--new", "b", "--old", "c", "--new", "d", "--json", "--base", "v1"]);
    expect(r.positionals).toEqual(["abc"]);
    expect(r.values.old).toEqual(["a", "c"]);
    expect(r.values.new).toEqual(["b", "d"]);
    expect(r.values.json).toBe(true);
    expect(r.values.base).toBe("v1");
  });
  test("values that look like flags via = form", () => {
    expect(parseCommandArgs(opts, ["--old=-x", "--new=--y"]).values).toMatchObject({ old: ["-x"], new: ["--y"] });
  });
  test("unknown option is a usage error", () => {
    expect(() => parseCommandArgs(opts, ["--nope"])).toThrow(UsageError);
  });
  test("missing value is a usage error", () => {
    expect(() => parseCommandArgs(opts, ["--base"])).toThrow(UsageError);
  });
});

describe("exit codes", () => {
  test("map per SPEC", () => {
    expect(exitCodeFor(new UsageError("x"))).toBe(2);
    expect(exitCodeFor(new AuthError("x"))).toBe(4);
    expect(exitCodeFor(new VitrineApiError(409, "conflict", "x"))).toBe(3);
    expect(exitCodeFor(new VitrineApiError(401, "unauthorized", "x"))).toBe(4);
    expect(exitCodeFor(new VitrineApiError(403, "forbidden", "x"))).toBe(4);
    expect(exitCodeFor(new VitrineApiError(422, "edit_failed", "x"))).toBe(1);
    expect(exitCodeFor(new VitrineApiError(0, "network", "x"))).toBe(1);
    expect(exitCodeFor(new Error("x"))).toBe(1);
  });
});

describe("file collection", () => {
  test("directory: recursive, skips dotfiles and node_modules, base64 for binary", () => {
    const dir = makeSite();
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "HEAD"), "x");
    const c = collect(dir);
    expect(c.kind).toBe("dir");
    expect(c.files.map((f) => f.path)).toEqual(["css/site.css", "img/dot.png", "index.html"]);
    const png = c.files.find((f) => f.path === "img/dot.png")!;
    expect(png.encoding).toBe("base64");
    expect(Buffer.from(png.content, "base64").equals(Buffer.from(PNG))).toBe(true);
    expect(c.files.find((f) => f.path === "index.html")!.encoding).toBe("utf8");
    expect(c.totalBytes).toBe(c.files.reduce((n, f) => n + f.size, 0));
  });
  test("follows file symlinks", () => {
    const dir = tmp();
    writeFileSync(join(dir, "real.txt"), "hi");
    symlinkSync(join(dir, "real.txt"), join(dir, "link.txt"));
    expect(listDir(dir)).toEqual(["link.txt", "real.txt"]);
  });
  test("single html file becomes index.html; others keep name; --path overrides", () => {
    expect(singleFileTarget("/a/report.html")).toBe("index.html");
    expect(singleFileTarget("/a/x.HTM")).toBe("index.html");
    expect(singleFileTarget("/a/logo.svg")).toBe("logo.svg");
    expect(singleFileTarget("/a/report.html", "/pages/r.html")).toBe("pages/r.html");
    const dir = tmp();
    writeFileSync(join(dir, "report.html"), "<h1>x</h1>");
    const c = collect(join(dir, "report.html"));
    expect(c.kind).toBe("file");
    expect(c.files).toEqual([{ path: "index.html", content: "<h1>x</h1>", encoding: "utf8", size: 10 }]);
  });
  test("--path with a directory is a usage error; missing path is a usage error", () => {
    expect(() => collect(makeSite(), { path: "x" })).toThrow(UsageError);
    expect(() => collect("/definitely/not/here")).toThrow(UsageError);
  });
  test("empty directory and too many files are usage errors", () => {
    const empty = tmp();
    writeFileSync(join(empty, ".hidden"), "x");
    expect(() => collect(empty)).toThrow(/nothing to publish/);
    const many = tmp();
    for (let i = 0; i < 257; i++) writeFileSync(join(many, `f${i}.txt`), "x");
    expect(() => collect(many)).toThrow(/too many files/);
  });
  test("text detection", () => {
    expect(isText(new TextEncoder().encode("héllo ✓"))).toBe(true);
    expect(isText(PNG)).toBe(false);
    expect(isText(new Uint8Array([0xff, 0xfe, 0x41]))).toBe(false);
    expect(encodeFile("a", new Uint8Array([0xc3, 0x28])).encoding).toBe("base64");
  });
  test("htmlTitle", () => {
    expect(htmlTitle("<html><head><title>\n  A &amp; B </title>")).toBe("A & B");
    expect(htmlTitle("<h1>none</h1>")).toBeUndefined();
  });
});

describe("config", () => {
  test("path honours VITRINE_CONFIG, XDG_CONFIG_HOME, HOME", () => {
    expect(configPath({ HOME: "/h" })).toBe("/h/.config/vitrine/config.json");
    expect(configPath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/vitrine/config.json");
    expect(configPath({ VITRINE_CONFIG: "/c.json" })).toBe("/c.json");
  });
  test("precedence: flags > env > file", () => {
    const home = tmp();
    const env = { HOME: home } as Record<string, string>;
    writeConfig(configPath(env), { url: "http://file", token: "vt_file" });
    expect(resolveConfig(env, {})).toMatchObject({ url: "http://file", token: "vt_file" });
    const env2 = { ...env, VITRINE_URL: "http://env", VITRINE_TOKEN: "vt_env" };
    expect(resolveConfig(env2, {})).toMatchObject({ url: "http://env", token: "vt_env" });
    expect(resolveConfig(env2, { url: "http://flag", token: "vt_flag" })).toMatchObject({ url: "http://flag", token: "vt_flag" });
  });
});

describe("helpers", () => {
  test("parseEditsFile accepts array, object, and old/new aliases", () => {
    expect(parseEditsFile('[{"old_text":"a","new_text":"b"}]').edits).toEqual([{ old_text: "a", new_text: "b" }]);
    expect(parseEditsFile('{"path":"x.html","base_version":"v1","edits":[{"old":"a","new":"b"}]}')).toEqual({
      path: "x.html",
      base_version: "v1",
      edits: [{ old_text: "a", new_text: "b" }],
    });
    expect(() => parseEditsFile("{")).toThrow(UsageError);
    expect(() => parseEditsFile('[{"old_text":1}]')).toThrow(UsageError);
  });
  test("fileEntries normalises list shapes", () => {
    expect(fileEntries({ files: [{ path: "a" }, "b"] }).map((f) => f.path)).toEqual(["a", "b"]);
    expect(fileEntries({ files: { "a.html": { size: 1 } } })).toEqual([{ path: "a.html", size: 1 }]);
    expect(fileEntries({ version: { files: { x: {} } } }).map((f) => f.path)).toEqual(["x"]);
    expect(fileEntries([{ path: "z" }]).map((f) => f.path)).toEqual(["z"]);
  });
  test("safeJoin refuses traversal", () => {
    expect(safeJoin("/tmp/out", "a/b.html")).toBe("/tmp/out/a/b.html");
    expect(() => safeJoin("/tmp/out", "../evil")).toThrow();
    expect(safeJoin("/tmp/out", "/abs.html")).toBe("/tmp/out/abs.html");
  });
});
