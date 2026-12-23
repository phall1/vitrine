// Minimal in-memory implementation of SPEC's HTTP API, used to test the CLI
// without the real server. Mirrors the contract, not the real implementation.

type Files = Record<string, Uint8Array>;
interface Ver { id: string; parent_version: string | null; label: string | null; created_at: string; files: Files }
interface Art { id: string; title: string; icon: string | null; visibility: string; live_version: string; versions: Ver[]; deleted: boolean; kv: Map<string, unknown> }

/** Public origin the mock reports in URLs; deliberately different from the API URL clients call. */
export const MOCK_PUBLIC_ORIGIN = "https://vitrine.public.example";

export const MOCK_TOKEN = "vt_mocktoken";

export function startMockServer() {
  const arts = new Map<string, Art>();
  let n = 0;
  const now = () => new Date().toISOString();
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const err = (status: number, error: string, message: string, extra: object = {}) =>
    json({ error, message, ...extra }, status);

  const decode = (files: { path: string; content: string; encoding?: string }[]): Files =>
    Object.fromEntries(
      files.map((f) => [f.path, f.encoding === "base64" ? new Uint8Array(Buffer.from(f.content, "base64")) : new TextEncoder().encode(f.content)]),
    );
  const meta = (files: Files) =>
    Object.fromEntries(Object.entries(files).map(([p, b]) => [p, { sha256: "x", size: b.byteLength, content_type: "text/html" }]));
  const pub = (a: Art) => ({ id: a.id, title: a.title, icon: a.icon, owner: "agent", visibility: a.visibility, live_version: a.live_version, created_at: now(), updated_at: now(), deleted_at: null });
  const urls = (a: Art) => ({
    viewer: `${MOCK_PUBLIC_ORIGIN}/v/${a.id}`,
    live: `${MOCK_PUBLIC_ORIGIN}/a/${a.id}/live/`,
    version: `${MOCK_PUBLIC_ORIGIN}/a/${a.id}/${a.live_version}/`,
  });
  // Compact write response like the real server: urls once at the top level, manifest only with ?verbose=1.
  const envelope = (a: Art, verbose: boolean) => {
    const v = a.versions.find((x) => x.id === a.live_version)!;
    const base = { id: v.id, artifact_id: a.id, parent_version: v.parent_version, label: v.label, created_at: v.created_at };
    return {
      artifact: pub(a),
      version: verbose ? { ...base, files: meta(v.files) } : { ...base, file_count: Object.keys(v.files).length },
      urls: urls(a),
    };
  };
  const newVersion = (a: Art | null, files: Files, label?: string): Ver => ({
    id: `v_${String(++n).padStart(4, "0")}`,
    parent_version: a?.live_version ?? null,
    label: label ?? null,
    created_at: now(),
    files,
  });

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const verbose = url.searchParams.get("verbose") === "1";
      const p = url.pathname.replace(/^\/api\/v1/, "");
      if (p === "/guide") return new Response(`# Guide${url.searchParams.get("topic") ? ` (${url.searchParams.get("topic")})` : ""}\nRules.`, { headers: { "content-type": "text/markdown" } });
      if (req.headers.get("authorization") !== `Bearer ${MOCK_TOKEN}`) return err(401, "unauthorized", "bad token");
      const body = req.method === "GET" || req.method === "DELETE" ? undefined : await req.json().catch(() => undefined);
      const seg = p.split("/").filter(Boolean).map(decodeURIComponent);

      if (seg[0] === "tokens" && req.method === "POST") return json({ id: "tok_1", name: body.name, token: "vt_new" }, 201);
      if (seg[0] !== "artifacts") return err(404, "not_found", "no route");
      if (seg.length === 1 && req.method === "GET") {
        const items = [...arts.values()].filter((a) => !a.deleted).map(pub);
        return json({ artifacts: items, next_cursor: null });
      }
      if (seg.length === 1 && req.method === "POST") {
        const files = decode(body.files);
        if (!files["index.html"] && !files["world.json"]) return err(400, "missing_index", "index.html required");
        const id = crypto.randomUUID();
        const a: Art = { id, title: body.title, icon: body.icon ?? null, visibility: "private", live_version: "", versions: [], deleted: false, kv: new Map() };
        const v = newVersion(null, files, body.label);
        a.versions.push(v);
        a.live_version = v.id;
        arts.set(id, a);
        return json(envelope(a, verbose), 201);
      }
      const a = arts.get(seg[1]!);
      if (!a || a.deleted) return err(404, "not_found", "no such artifact");
      const live = () => a.versions.find((v) => v.id === a.live_version)!;
      const checkBase = (b: string) => (b !== a.live_version ? err(409, "conflict", "base_version is not live", { live_version: a.live_version }) : null);
      const sub = seg[2];
      if (!sub) {
        if (req.method === "GET") return json({ ...pub(a), urls: urls(a) });
        if (req.method === "DELETE") {
          a.deleted = true;
          return json({ ok: true });
        }
        if (req.method === "PATCH") {
          const c = body.base_version === undefined ? null : checkBase(body.base_version);
          if (c) return c;
          if (body.visibility) a.visibility = body.visibility;
          if (body.title) a.title = body.title;
          if (body.icon) a.icon = body.icon;
          return json({ ...pub(a), urls: urls(a) });
        }
      }
      if (sub === "versions" && req.method === "GET") {
        return json({ versions: a.versions.map(({ files: _f, ...v }) => v) });
      }
      if (sub === "versions" && req.method === "POST") {
        const c = checkBase(body.base_version);
        if (c) return c;
        const files = body.mode === "replace" ? decode(body.files) : { ...live().files, ...decode(body.files) };
        for (const r of body.remove ?? []) delete files[r];
        const v = newVersion(a, files, body.label);
        a.versions.push(v);
        a.live_version = v.id;
        if (body.title) a.title = body.title;
        return json(envelope(a, verbose), 201);
      }
      if (sub === "edits" && req.method === "POST") {
        const c = checkBase(body.base_version);
        if (c) return c;
        const path = body.path ?? "index.html";
        let text = new TextDecoder().decode(live().files[path]);
        for (const [i, e] of body.edits.entries()) {
          const count = text.split(e.old_text).length - 1;
          if (count !== 1) return err(422, "edit_failed", `edit ${i}: old_text matched ${count} times`, { edit_index: i });
          text = text.replace(e.old_text, () => e.new_text);
        }
        const v = newVersion(a, { ...live().files, [path]: new TextEncoder().encode(text) });
        a.versions.push(v);
        a.live_version = v.id;
        return json(envelope(a, verbose), 201);
      }
      if (sub === "rollback" && req.method === "POST") {
        const c = body.base_version === undefined ? null : checkBase(body.base_version);
        if (c) return c;
        const target = a.versions.find((v) => v.id === body.version);
        if (!target) return err(404, "not_found", "no such version");
        const v = newVersion(a, target.files, `rollback to ${target.id}`);
        a.versions.push(v);
        a.live_version = v.id;
        return json(envelope(a, verbose));
      }
      if (sub === "files") {
        const vid = url.searchParams.get("version") ?? a.live_version;
        const v = a.versions.find((x) => x.id === vid);
        if (!v) return err(404, "not_found", "no such version");
        if (seg.length === 3) return json({ version: v.id, files: Object.entries(meta(v.files)).map(([path, m]) => ({ path, ...m })) });
        const fp = seg.slice(3).join("/");
        const bytes = v.files[fp];
        if (!bytes) return err(404, "not_found", "no such file");
        return new Response(bytes as Uint8Array<ArrayBuffer>);
      }
      if (sub === "kv") {
        const scope = url.searchParams.get("scope") ?? "shared";
        if (scope !== "shared" && scope !== "user") return err(400, "invalid_request", "bad scope");
        const ns = (k: string) => `${scope}:${k}`;
        const key = seg[3];
        if (!key && req.method === "GET") {
          const prefix = ns(url.searchParams.get("prefix") ?? "");
          return json({ scope, keys: [...a.kv.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ key: k.slice(scope.length + 1) })) });
        }
        if (key && req.method === "PUT") {
          if (!body || !("value" in body)) return err(400, "bad_request", 'body must be {"value": ...}');
          a.kv.set(ns(key), body.value);
          return json({ key, scope, value: body.value });
        }
        if (key && req.method === "POST") {
          if (body?.op !== "incr") return err(400, "invalid_request", "op must be incr");
          const cur = a.kv.get(ns(key)) ?? 0;
          if (typeof cur !== "number") return err(409, "not_a_number", "not a number");
          a.kv.set(ns(key), cur + (body.delta ?? 1));
          return json({ key, scope, value: a.kv.get(ns(key)) });
        }
        if (key && req.method === "GET") {
          return a.kv.has(ns(key)) ? json({ key, scope, value: a.kv.get(ns(key)) }) : err(404, "not_found", "no such key");
        }
        if (key && req.method === "DELETE") {
          return json({ deleted: a.kv.delete(ns(key)), key, scope });
        }
      }
      return err(404, "not_found", "no route");
    },
  });
  return { url: `http://localhost:${server.port}`, stop: () => server.stop(true) };
}
