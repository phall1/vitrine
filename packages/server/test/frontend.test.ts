import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REQUIRED_FRONTEND_FILES,
  contentTypeFor,
  isTextContentType,
  listFiles,
  validateFrontendDir,
} from "../../web/contract";
import { decodeAssetBody } from "../src/ui";
import worker, { demoPublishEnabled } from "../../web/worker";

describe("front-end tree contract", () => {
  const withDir = (fn: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "vitrine-fe-"));
    try {
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("requires the two HTML entry points", () => {
    expect(REQUIRED_FRONTEND_FILES).toEqual(["index.html", "app/index.html"]);
    withDir((dir) => {
      expect(validateFrontendDir(join(dir, "missing"))).toEqual([`front end directory not found: ${join(dir, "missing")}`]);
      expect(validateFrontendDir(dir)).toEqual([
        "missing required front-end file: index.html",
        "missing required front-end file: app/index.html",
      ]);
      mkdirSync(join(dir, "app"), { recursive: true });
      writeFileSync(join(dir, "index.html"), "<!doctype html>");
      writeFileSync(join(dir, "app/index.html"), "");
      expect(validateFrontendDir(dir)).toEqual(["empty required front-end file: app/index.html"]);
      writeFileSync(join(dir, "app/index.html"), "<!doctype html>");
      expect(validateFrontendDir(dir)).toEqual([]);
    });
  });

  test("lists files sorted relative to the root", () => {
    withDir((dir) => {
      mkdirSync(join(dir, "app/pkg"), { recursive: true });
      writeFileSync(join(dir, "index.html"), "x");
      writeFileSync(join(dir, "app/pkg/run.wasm"), "wasm");
      expect(listFiles(dir)).toEqual(["app/pkg/run.wasm", "index.html"]);
    });
  });

  test("maps binary and text asset types (WASM front ends)", () => {
    expect(contentTypeFor("app/run.wasm")).toBe("application/wasm");
    expect(contentTypeFor("app/main.js")).toBe("text/javascript; charset=utf-8");
    expect(contentTypeFor("fonts/x.woff2")).toBe("font/woff2");
    expect(contentTypeFor("README")).toBe("application/octet-stream");
    expect(isTextContentType("application/wasm")).toBe(false);
    expect(isTextContentType("image/png")).toBe(false);
    expect(isTextContentType("image/svg+xml")).toBe(true);
    expect(isTextContentType("text/html; charset=utf-8")).toBe(true);
    expect(isTextContentType("application/json; charset=utf-8")).toBe(true);
  });

  test("decodes base64-embedded binary assets back to bytes", () => {
    const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 255]);
    const b64 = Buffer.from(bytes).toString("base64");
    expect(decodeAssetBody({ body: b64, encoding: "base64" })).toEqual(bytes);
    expect(decodeAssetBody({ body: "hello" })).toBe("hello");
  });
});

describe("static demo worker", () => {
  const envWith = (files: Record<string, string> = {}, vars: { DEMO_PUBLISH?: string } = {}) => ({
    ASSETS: {
      fetch: async (req: Request) => {
        const path = new URL(req.url).pathname;
        const body = files[path];
        return body === undefined ? new Response("missing", { status: 404 }) : new Response(body, { status: 200 });
      },
    },
    ...vars,
  });

  const health = async (vars: { DEMO_PUBLISH?: string }) => {
    const res = await worker.fetch(new Request("https://demo.test/api/v1/health"), envWith({}, vars));
    return res.json();
  };

  test("serves the marketing landing at / (unlike the app-only live server)", async () => {
    const res = await worker.fetch(
      new Request("https://demo.test/"),
      envWith({ "/index.html": '<!doctype html><title>landing</title><script src="/landing.js"></script>' }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("/landing.js");
  });

  test("defaults off and is enabled only by an explicit truthy DEMO_PUBLISH", async () => {
    expect(await health({})).toEqual({ ok: false, demo: true, publish: false });
    expect(await health({ DEMO_PUBLISH: "false" })).toEqual({ ok: false, demo: true, publish: false });
    expect(await health({ DEMO_PUBLISH: "true" })).toEqual({ ok: false, demo: true, publish: true });
    expect(demoPublishEnabled({ DEMO_PUBLISH: "1" })).toBe(true);
    expect(demoPublishEnabled({ DEMO_PUBLISH: "yes" })).toBe(true);
  });
});
