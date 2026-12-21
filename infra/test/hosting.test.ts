import { describe, expect, test } from "bun:test";
import { cloudflareHoster } from "../src/hosters/cloudflare";
import { localHoster } from "../src/hosters/local";
import { portableHoster } from "../src/hosters/portable";
import { UnknownHosterError, hosterNameFor, resolveHoster } from "../src/hosting";

describe("hoster registry", () => {
  const registry = { local: localHoster, cloudflare: cloudflareHoster, portable: portableHoster };

  test("every built-in hoster implements the contract", () => {
    for (const [name, hoster] of Object.entries(registry)) {
      expect(hoster.name).toBe(name);
      expect(hoster.description.length).toBeGreaterThan(8);
      expect(typeof hoster.deploy).toBe("function");
    }
  });

  test("stage selects the hoster and VITRINE_HOSTER overrides it", () => {
    expect(hosterNameFor("cloudflare", {})).toBe("cloudflare");
    expect(hosterNameFor("cloudflare", { VITRINE_HOSTER: " portable " })).toBe("portable");
    expect(hosterNameFor("local", { VITRINE_HOSTER: "" })).toBe("local");
  });

  test("resolveHoster returns the hoster or a listing error", () => {
    expect(resolveHoster("local", registry)).toBe(localHoster);
    expect(resolveHoster("portable", registry)).toBe(portableHoster);
    let err: unknown;
    try {
      resolveHoster("fly", registry);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UnknownHosterError);
    expect((err as Error).message).toContain("cloudflare, local, portable");
  });
});
