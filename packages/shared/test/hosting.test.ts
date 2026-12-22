import { describe, expect, test } from "bun:test";
import {
  DEFAULT_ACCESS_BYPASS,
  DEFAULT_ACCESS_PEOPLE,
  accessEnabled,
  accessIncludeRules,
  defaultAdmins,
  originFromDomain,
  parseList,
  vitrineAccessApps,
  vitrineWorkerEnv,
} from "../src/hosting";

describe("hosting descriptors", () => {
  test("parseList splits, trims and drops empties", () => {
    expect(parseList(" a@x.test, b@y.test ,, ")).toEqual(["a@x.test", "b@y.test"]);
    expect(parseList(undefined)).toEqual([]);
    expect(parseList("")).toEqual([]);
  });

  test("accessIncludeRules combines emails and domains", () => {
    expect(accessIncludeRules({ emails: ["a@x.test"], domains: ["y.test"] })).toEqual([
      { email: "a@x.test" },
      { emailDomain: "y.test" },
    ]);
    expect(accessEnabled({})).toBe(false);
    expect(accessEnabled({ emails: ["a@x.test"] })).toBe(true);
    expect(accessEnabled({ domains: ["y.test"] })).toBe(true);
  });

  test("vitrineAccessApps asks people to sign in on their paths and leaves the rest open", () => {
    for (const path of ["/api/*", "/mcp", "/a/*", "/llms.txt", "/.well-known/*", "/cli/*"]) expect(DEFAULT_ACCESS_BYPASS).toContain(path);
    // Approving an agent must always need a sign-in; `/` must not (see DEFAULT_ACCESS_PEOPLE).
    for (const path of ["/connect", "/connect/*", "/app/*", "/v/*"]) expect(DEFAULT_ACCESS_PEOPLE).toContain(path);
    expect([...DEFAULT_ACCESS_PEOPLE, ...DEFAULT_ACCESS_BYPASS]).not.toContain("/");
    const apps = vitrineAccessApps({ hostname: "v.example.test", emails: ["a@x.test"], domains: ["y.test"] });
    expect(apps.allow).toMatchObject({
      name: "vitrine — v.example.test",
      domain: "v.example.test/app",
      destinations: DEFAULT_ACCESS_PEOPLE.map((path) => ({ type: "public", uri: `v.example.test${path}` })),
      sessionDuration: "24h",
      appLauncherVisible: true,
      autoRedirectToIdentity: false,
    });
    expect(apps.allow.policies).toEqual([
      { name: "vitrine people", decision: "allow", include: [{ email: "a@x.test" }, { emailDomain: "y.test" }] },
    ]);
    expect(apps.bypass).toMatchObject({
      destinations: DEFAULT_ACCESS_BYPASS.map((path) => ({ type: "public", uri: `v.example.test${path}` })),
      appLauncherVisible: false,
    });
    expect(apps.bypass!.policies).toEqual([
      { name: "machine clients and sandboxed content", decision: "bypass", include: ["everyone"] },
    ]);
  });

  test("vitrineAccessApps protects the whole host with custom or empty bypass paths, validates inputs", () => {
    for (const bypassPaths of [["/api/*"], []]) {
      const { allow } = vitrineAccessApps({ hostname: "v.example", emails: ["a@x"], bypassPaths });
      expect(allow.domain).toBe("v.example");
      expect(allow.destinations).toBeUndefined();
    }
    expect(vitrineAccessApps({ hostname: "v.example", emails: ["a@x"], bypassPaths: ["/api/*"] }).bypass!.destinations).toEqual([
      { type: "public", uri: "v.example/api/*" },
    ]);
    expect(vitrineAccessApps({ hostname: "v.example", emails: ["a@x"], bypassPaths: [] }).bypass).toBeUndefined();
    expect(() => vitrineAccessApps({ hostname: "https://v.example", emails: ["a@x"] })).toThrow(/bare hostname/);
    expect(() => vitrineAccessApps({ hostname: "v.example", emails: ["a@x"], bypassPaths: ["api/*"] })).toThrow(/start with/);
    expect(() => vitrineAccessApps({ hostname: "v.example" })).toThrow(/at least one email/);
  });

  test("vitrineWorkerEnv assembles plain Worker vars", () => {
    expect(vitrineWorkerEnv({})).toEqual({ TRUST_TAILSCALE_HEADERS: "0" });
    expect(
      vitrineWorkerEnv({
        appOrigin: "https://v.example",
        contentOrigin: "https://c.example",
        admins: ["a@x.test"],
        accessTeamDomain: "team.cloudflareaccess.com",
        trustIdentityHeader: "X-Auth-Request-Email",
        trustTailscaleHeaders: true,
      }),
    ).toEqual({
      TRUST_TAILSCALE_HEADERS: "1",
      APP_ORIGIN: "https://v.example",
      CONTENT_ORIGIN: "https://c.example",
      ADMINS: "a@x.test",
      ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
      TRUST_IDENTITY_HEADER: "X-Auth-Request-Email",
    });
  });

  test("defaultAdmins falls back to Access emails", () => {
    expect(defaultAdmins(undefined, ["a@x.test", "b@x.test"])).toEqual(["a@x.test", "b@x.test"]);
    expect(defaultAdmins("boss@x.test", ["a@x.test"])).toEqual(["boss@x.test"]);
    expect(defaultAdmins("", ["a@x.test"])).toEqual(["a@x.test"]);
  });

  test("originFromDomain normalizes bare hosts and keeps schemes", () => {
    expect(originFromDomain("v.example.test")).toBe("https://v.example.test");
    expect(originFromDomain("http://localhost:8790/")).toBe("http://localhost:8790");
    expect(originFromDomain(" https://v.example.test/ ")).toBe("https://v.example.test");
    expect(originFromDomain(undefined, "http://fallback")).toBe("http://fallback");
    expect(originFromDomain("  ")).toBeUndefined();
  });
});
