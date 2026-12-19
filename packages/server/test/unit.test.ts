import { describe, expect, test } from "bun:test";
import { BRIDGE_SHIM, injectBridge } from "../src/content";
import { applyEdits, validatePath } from "../src/util";

describe("applyEdits", () => {
  test("applies in order against the evolving text", () => {
    expect(applyEdits("a b c", [{ old_text: "a", new_text: "b" }, { old_text: "b b", new_text: "x" }])).toEqual({ ok: true, text: "x c" });
  });
  test("reports first failing edit", () => {
    expect(applyEdits("aa", [{ old_text: "a", new_text: "b" }])).toEqual({ ok: false, index: 0, reason: "ambiguous", matches: 2 });
    expect(applyEdits("ab", [{ old_text: "a", new_text: "x" }, { old_text: "a", new_text: "y" }])).toMatchObject({ index: 1, reason: "not_found" });
  });
  test("counts overlapping matches as ambiguous", () => {
    expect(applyEdits("aaa", [{ old_text: "aa", new_text: "b" }])).toMatchObject({ ok: false, matches: 2 });
  });
});

describe("validatePath", () => {
  test("accepts normal paths", () => {
    expect(validatePath("index.html")).toBe("index.html");
    expect(validatePath("./a/b.css")).toBe("a/b.css");
  });
  for (const p of ["", "/abs", "a/../b", "a//b", "a\\b", "..", "a/./b", "x\u0000"]) {
    test(`rejects ${JSON.stringify(p)}`, () => expect(() => validatePath(p)).toThrow());
  }
});

describe("injectBridge", () => {
  test("after <head>", () => expect(injectBridge("<!doctype html><html><head><title>")).toBe(`<!doctype html><html><head>${BRIDGE_SHIM}<title>`));
  test("never before doctype", () => expect(injectBridge("<!DOCTYPE html><p>x")).toBe(`<!DOCTYPE html>${BRIDGE_SHIM}<p>x`));
  test("bare fragment", () => expect(injectBridge("<p>x")).toBe(`${BRIDGE_SHIM}<p>x`));
});
