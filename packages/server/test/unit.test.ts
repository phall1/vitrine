import { describe, expect, test } from "bun:test";
import { parseContentType } from "../src/api";
import { type Jwk, accessJwt, hostAllowed, isProxyIdentity, resolvePrincipal, verifyAccessJwt } from "../src/auth";
import { bridgeNonce, bridgeShim, injectBridge, mintBridgeNonce } from "../src/content";
import type { Env } from "../src/env";
import { htmlTitle } from "../src/html-title";
import { LIMITS, applyEdits, b64urlEncode, validatePath } from "../src/util";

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
  const SHIM = bridgeShim();
  test("after <head>", () => expect(injectBridge("<!doctype html><html><head><title>")).toBe(`<!doctype html><html><head>${SHIM}<title>`));
  test("never before doctype", () => expect(injectBridge("<!DOCTYPE html><p>x")).toBe(`<!DOCTYPE html>${SHIM}<p>x`));
  test("bare fragment", () => expect(injectBridge("<p>x")).toBe(`${SHIM}<p>x`));
  test("nonce is embedded as a JS string literal", () => {
    expect(injectBridge("<p>x", "abcdefghijklmnop")).toContain('const N="abcdefghijklmnop",');
    expect(SHIM).toContain("const N=null,");
  });
});

describe("bridgeNonce (HMAC-bound to artifact + version, short expiry)", () => {
  const env = { SIGNING_KEY: "unit-test-signing-key" } as unknown as Env;
  const u = (vn: string) => new URL(`https://c.example/a/x/live/?vn=${encodeURIComponent(vn)}`);
  test("a minted nonce verifies for its artifact and version", async () => {
    const vn = await mintBridgeNonce(env, "art-a", "v_1");
    expect(await bridgeNonce(env, u(vn), "art-a", "v_1")).toBe(vn);
  });
  test("refused for another artifact or version", async () => {
    const vn = await mintBridgeNonce(env, "art-a", "v_1");
    expect(await bridgeNonce(env, u(vn), "art-b", "v_1")).toBeNull();
    expect(await bridgeNonce(env, u(vn), "art-a", "v_2")).toBeNull();
  });
  test("refused when expired or tampered", async () => {
    expect(await bridgeNonce(env, u(await mintBridgeNonce(env, "art-a", "v_1", -1)), "art-a", "v_1")).toBeNull();
    const [rand, exp, sig] = (await mintBridgeNonce(env, "art-a", "v_1")).split(".");
    expect(await bridgeNonce(env, u(`${rand}.${Number(exp) + 60}.${sig}`), "art-a", "v_1")).toBeNull();
  });
  for (const bad of ["", "a".repeat(32), "n0nce_" + "a".repeat(20), '"aaaaaaaaaaaaaaaaaa']) {
    test(`unsigned ${JSON.stringify(bad.slice(0, 20))} is refused`, async () => expect(await bridgeNonce(env, u(bad), "art-a", "v_1")).toBeNull());
  }
});

describe("isProxyIdentity (proxy identities can never be token-only principals)", () => {
  for (const ok of ["phalldev@gmail.com", "alice@github"]) test(`accepts ${ok}`, () => expect(isProxyIdentity(ok)).toBe(true));
  for (const no of ["admin", "alice", "", "a@b@c", "a b@c", "a@b\n"]) test(`rejects ${JSON.stringify(no)}`, () => expect(isProxyIdentity(no)).toBe(false));
});

describe("hostAllowed", () => {
  const url = (h: string) => new URL(`http://${h}/`);
  const tailnet = { APP_ORIGIN: "https://mac.tail.ts.net:8446", TRUST_TAILSCALE_HEADERS: "1" } as unknown as Env;
  test("tailnet: app host and loopback (token-only) pass, anything else is rejected", () => {
    expect(hostAllowed(tailnet, url("mac.tail.ts.net:8446"))).toBe(true);
    expect(hostAllowed(tailnet, url("127.0.0.1:8790"))).toBe(true);
    expect(hostAllowed(tailnet, url("evil.example"))).toBe(false);
    expect(hostAllowed(tailnet, url("mac.tail.ts.net"))).toBe(false);
  });
  test("APP_ORIGIN set (no Tailscale): only app/content hosts; loopback only for a loopback app origin", () => {
    const cf = { APP_ORIGIN: "https://v.example", CONTENT_ORIGIN: "https://c.example" } as unknown as Env;
    expect(hostAllowed(cf, url("v.example"))).toBe(true);
    expect(hostAllowed(cf, url("c.example"))).toBe(true);
    expect(hostAllowed(cf, url("evil.example"))).toBe(false);
    expect(hostAllowed(cf, url("localhost:8787"))).toBe(false);
    const dev = { APP_ORIGIN: "http://localhost:8787" } as unknown as Env;
    expect(hostAllowed(dev, url("127.0.0.1:9999"))).toBe(true);
    expect(hostAllowed(dev, url("evil.example"))).toBe(false);
  });
  test("no APP_ORIGIN and no Tailscale trust: unrestricted", () => expect(hostAllowed({} as Env, url("anything.example"))).toBe(true));
});

describe("parseContentType", () => {
  for (const ok of ["text/html", "text/html; charset=utf-8", "application/vnd.api+json", 'text/plain;charset="a b"']) {
    test(`accepts ${JSON.stringify(ok)}`, () => expect(parseContentType(ok, 0)).toBe(ok));
  }
  for (const no of ["text/html\r\nSet-Cookie: x=1", "text/html\nx", "text", "text/", "/x", "text/html; x", "a/b c", 5]) {
    test(`rejects ${JSON.stringify(no)}`, () => expect(() => parseContentType(no, 0)).toThrow(expect.objectContaining({ code: "invalid_content_type" })));
  }
});

describe("verifyAccessJwt claims", () => {
  const env = { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud-1" } as unknown as Env;
  const enc = (o: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(o)));
  let keys: Jwk[] = [];
  let priv: CryptoKey;
  const sign = async (claims: Record<string, unknown>) => {
    const head = enc({ alg: "RS256", kid: "k1" });
    const body = enc(claims);
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", priv, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${b64urlEncode(new Uint8Array(sig))}`;
  };
  const now = () => Math.floor(Date.now() / 1000);
  const good = () => ({ aud: ["aud-1"], iss: "https://team.cloudflareaccess.com", exp: now() + 300, nbf: now() - 5, email: "a@b.c" });
  test("valid token → email; missing exp, future nbf, wrong iss or aud → null", async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    priv = pair.privateKey;
    keys = [{ ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as Jwk), kid: "k1" }];
    expect(await verifyAccessJwt(env, await sign(good()), keys)).toBe("a@b.c");
    const { exp: _exp, ...noExp } = good();
    expect(await verifyAccessJwt(env, await sign(noExp), keys)).toBeNull();
    expect(await verifyAccessJwt(env, await sign({ ...good(), exp: now() - 1 }), keys)).toBeNull();
    expect(await verifyAccessJwt(env, await sign({ ...good(), nbf: now() + 300 }), keys)).toBeNull();
    expect(await verifyAccessJwt(env, await sign({ ...good(), iss: "https://evil.cloudflareaccess.com" }), keys)).toBeNull();
    expect(await verifyAccessJwt(env, await sign({ ...good(), aud: "other" }), keys)).toBeNull();
  });
});

describe("accessJwt", () => {
  const ctx = (headers: Record<string, string>) => {
    const raw = new Request("https://app.example/", { headers });
    return { req: { raw, header: (name: string) => raw.headers.get(name) ?? undefined } } as never;
  };
  test("prefers the Access header, falls back to the CF_Authorization cookie (bypassed paths)", () => {
    expect(accessJwt(ctx({ "cf-access-jwt-assertion": "hdr" }))).toBe("hdr");
    expect(accessJwt(ctx({ cookie: "a=1; CF_Authorization=cookie-jwt; b=2" }))).toBe("cookie-jwt");
    expect(accessJwt(ctx({ "cf-access-jwt-assertion": "hdr", cookie: "CF_Authorization=cookie-jwt" }))).toBe("hdr");
    expect(accessJwt(ctx({}))).toBeUndefined();
  });
});

describe("reverse-proxy identity header (TRUST_IDENTITY_HEADER)", () => {
  const ctx = (env: Partial<Env>, url: string, headers: Record<string, string>) => {
    const raw = new Request(url, { headers });
    return {
      env,
      req: { raw, url, header: (name: string) => raw.headers.get(name) ?? undefined },
    } as never;
  };
  const env = (over: Partial<Env> = {}) =>
    ({
      APP_ORIGIN: "https://v.example",
      TRUST_IDENTITY_HEADER: "X-Auth-Request-Email",
      ADMINS: "boss@corp.test",
      ...over,
    }) as unknown as Env;
  test("trusts the configured header as an ambient email on the app host", async () => {
    const auth = await resolvePrincipal(ctx(env(), "https://v.example/api/v1/whoami", { "x-auth-request-email": "alice@corp.test" }));
    expect(auth).toMatchObject({ principal: "alice@corp.test", via: "header", ambient: true, admin: false });
  });
  test("header is ignored on other hosts, without APP_ORIGIN, or when unset", async () => {
    expect(await resolvePrincipal(ctx(env(), "https://evil.example/", { "x-auth-request-email": "alice@corp.test" }))).toBeNull();
    expect(
      await resolvePrincipal(ctx(env({ APP_ORIGIN: undefined }), "https://v.example/", { "x-auth-request-email": "alice@corp.test" })),
    ).toBeNull();
    expect(await resolvePrincipal(ctx(env({ TRUST_IDENTITY_HEADER: undefined }), "https://v.example/", { "x-auth-request-email": "alice@corp.test" }))).toBeNull();
  });
  test("non-email values (admin, lists, blank) are rejected and ADMINS applies", async () => {
    for (const bad of ["admin", "alice@corp.test, bob@corp.test", "", " alice"]) {
      expect(await resolvePrincipal(ctx(env(), "https://v.example/", { "x-auth-request-email": bad }))).toBeNull();
    }
    const auth = await resolvePrincipal(ctx(env(), "https://v.example/", { "x-auth-request-email": "boss@corp.test" }));
    expect(auth).toMatchObject({ principal: "boss@corp.test", admin: true });
  });
  test("invalid header names are ignored", async () => {
    expect(
      await resolvePrincipal(ctx(env({ TRUST_IDENTITY_HEADER: "Bad Header!" }), "https://v.example/", { "x-auth-request-email": "alice@corp.test" })),
    ).toBeNull();
  });
});

describe("htmlTitle", () => {
  const title = (html: string) => htmlTitle(new TextEncoder().encode(html));
  test("reads the page's own title", () => {
    expect(title("<TITLE lang=en>\n A < B &mdash; &#x27;x&#39; &bogus; </TITLE>")).toBe("A < B \u2014 'x' &bogus;");
    expect(title(`<title>${"x".repeat(5000)}</title>`)!.length).toBe(LIMITS.maxTitleLength);
    expect(title("<title>&#1114112;&#0;</title>")).toBe("&#1114112;&#0;");
    for (const none of ["<h1>x</h1>", "<title> </title>", "<title>open", "<titles>x</titles>", "<body><svg><title>Close icon</title></svg>", "<svg><title>Icon</title></svg>"]) {
      expect(title(none)).toBeUndefined();
    }
  });
  test("stays fast on a page built to be slow", () => {
    const start = performance.now();
    for (const part of ["<title", "<title ", "<title>", "<title></titl", "&#"]) title(part.repeat(2_000_000 / part.length));
    expect(performance.now() - start).toBeLessThan(500);
  });
});
