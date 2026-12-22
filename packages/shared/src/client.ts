// Thin typed client over the vitrine HTTP API (SPEC.md "HTTP API").
// Uses only global fetch, so it runs on Node >= 20, Bun, Deno and Workers.
import type {
  AccessGranted,
  AccessRequest,
  ApiErrorBody,
  Artifact,
  CreateArtifactBody,
  EditBody,
  ListArtifactsQuery,
  PatchArtifactBody,
  PublishResponse,
  PublishVersionBody,
  RollbackBody,
  StorageScope,
} from "./types";

/** `verbose: true` asks write endpoints for the full file manifest. */
export interface WriteOptions {
  verbose?: boolean;
}
export interface ScopeOptions {
  scope?: StorageScope;
}
const vq = (o?: WriteOptions) => (o?.verbose ? { verbose: 1 } : undefined);

export class VitrineApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: ApiErrorBody | undefined;
  constructor(status: number, code: string, message: string, body?: ApiErrorBody) {
    super(message);
    this.name = "VitrineApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
  get liveVersion(): string | undefined {
    const v = this.body?.live_version;
    return typeof v === "string" ? v : undefined;
  }
}

export interface ClientOptions {
  /** Server origin, e.g. https://vitrine.example (a trailing /api/v1 is tolerated). */
  url: string;
  token?: string;
  fetch?: typeof fetch;
  userAgent?: string;
}

type Query = Record<string, string | number | undefined>;

interface RequestOptions {
  query?: Query;
  body?: unknown;
}

export class VitrineClient {
  readonly origin: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;

  constructor(opts: ClientOptions) {
    this.origin = opts.url.replace(/\/+$/, "").replace(/\/api\/v1$/, "");
    this.token = opts.token;
    this.fetchImpl = opts.fetch ?? fetch;
    this.userAgent = opts.userAgent ?? "vitrine-client";
  }

  apiUrl(path: string, query?: Query): string {
    const u = new URL(`${this.origin}/api/v1${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  /** Low-level request returning the raw Response; throws VitrineApiError on non-2xx. */
  async raw(method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { "user-agent": this.userAgent };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const url = this.apiUrl(path, opts.query);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method, headers, body });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new VitrineApiError(0, "network", `cannot reach ${this.origin}: ${msg}`);
    }
    if (!res.ok) throw await toApiError(res);
    return res;
  }

  async json<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const res = await this.raw(method, path, opts);
    const text = await res.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  // ---- artifacts ----
  listArtifacts(q: ListArtifactsQuery = {}) {
    return this.json("GET", "/artifacts", { query: { ...q } });
  }
  createArtifact(body: CreateArtifactBody, opts?: WriteOptions) {
    return this.json<PublishResponse>("POST", "/artifacts", { body, query: vq(opts) });
  }
  getArtifact(id: string) {
    return this.json<Artifact & Record<string, unknown>>("GET", `/artifacts/${enc(id)}`);
  }
  listFiles(id: string, version?: string) {
    return this.json("GET", `/artifacts/${enc(id)}/files`, { query: { version } });
  }
  /** Raw file bytes. */
  async getFile(id: string, path: string, version?: string): Promise<Uint8Array> {
    const p = path.split("/").map(enc).join("/");
    const res = await this.raw("GET", `/artifacts/${enc(id)}/files/${p}`, { query: { version } });
    return new Uint8Array(await res.arrayBuffer());
  }
  publishVersion(id: string, body: PublishVersionBody, opts?: WriteOptions) {
    return this.json<PublishResponse>("POST", `/artifacts/${enc(id)}/versions`, { body, query: vq(opts) });
  }
  edit(id: string, body: EditBody, opts?: WriteOptions) {
    return this.json<PublishResponse>("POST", `/artifacts/${enc(id)}/edits`, { body, query: vq(opts) });
  }
  listVersions(id: string) {
    return this.json("GET", `/artifacts/${enc(id)}/versions`);
  }
  rollback(id: string, body: RollbackBody, opts?: WriteOptions) {
    return this.json<PublishResponse>("POST", `/artifacts/${enc(id)}/rollback`, { body, query: vq(opts) });
  }
  /** Returns the updated artifact (with its urls). */
  patchArtifact(id: string, body: PatchArtifactBody) {
    return this.json<Artifact & Record<string, unknown>>("PATCH", `/artifacts/${enc(id)}`, { body });
  }
  deleteArtifact(id: string) {
    return this.json("DELETE", `/artifacts/${enc(id)}`);
  }

  // ---- storage (kv); scope defaults to "shared" on the server ----
  kvGet(id: string, key: string, opts?: ScopeOptions) {
    return this.json("GET", `/artifacts/${enc(id)}/kv/${enc(key)}`, { query: { scope: opts?.scope } });
  }
  /** Body is `{value}`. */
  kvSet(id: string, key: string, value: unknown, opts?: ScopeOptions) {
    return this.json("PUT", `/artifacts/${enc(id)}/kv/${enc(key)}`, { body: { value }, query: { scope: opts?.scope } });
  }
  /** Atomic add; a missing key starts at 0. Returns `{key, scope, value, updated_at}`. */
  kvIncr(id: string, key: string, delta = 1, opts?: ScopeOptions) {
    return this.json<{ key: string; value: number }>("POST", `/artifacts/${enc(id)}/kv/${enc(key)}`, {
      body: { op: "incr", delta },
      query: { scope: opts?.scope },
    });
  }
  kvDelete(id: string, key: string, opts?: ScopeOptions) {
    return this.json("DELETE", `/artifacts/${enc(id)}/kv/${enc(key)}`, { query: { scope: opts?.scope } });
  }
  kvList(id: string, prefix?: string, opts?: ScopeOptions) {
    return this.json("GET", `/artifacts/${enc(id)}/kv`, { query: { prefix, scope: opts?.scope } });
  }

  // ---- getting access (a person approves in their browser) ----
  requestAccess(client_name: string) {
    return this.json<AccessRequest>("POST", "/oauth/device", { body: { client_name } });
  }
  /** Throws VitrineApiError with code `authorization_pending` or `slow_down` until the person answers. */
  collectAccess(device_code: string) {
    return this.json<AccessGranted>("POST", "/oauth/token", {
      body: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code },
    });
  }

  // ---- misc ----
  /** The agent guide as markdown (accepts text or a JSON {content|markdown|guide} body). */
  async guide(topic?: string): Promise<string> {
    const res = await this.raw("GET", "/guide", { query: { topic } });
    const text = await res.text();
    if (!(res.headers.get("content-type") ?? "").includes("json")) return text;
    try {
      const j = JSON.parse(text) as Record<string, unknown>;
      for (const k of ["content", "markdown", "guide", "text"]) {
        if (typeof j[k] === "string") return j[k] as string;
      }
      return JSON.stringify(j, null, 2);
    } catch {
      return text;
    }
  }
  /** Not in SPEC's API list; assumed endpoint backing `vitrine token create`. */
  createToken(name: string) {
    return this.json<Record<string, unknown>>("POST", "/tokens", { body: { name } });
  }
  openapi() {
    return this.json("GET", "/openapi.json");
  }
}

const enc = encodeURIComponent;

async function toApiError(res: Response): Promise<VitrineApiError> {
  const text = await res.text().catch(() => "");
  let body: ApiErrorBody | undefined;
  try {
    const j = JSON.parse(text);
    if (j && typeof j === "object") body = j as ApiErrorBody;
  } catch {
    /* non-JSON error body */
  }
  const code = typeof body?.error === "string" ? body.error : defaultCode(res.status);
  const message =
    (typeof body?.message === "string" && body.message) ||
    (text && !body ? text.slice(0, 500) : "") ||
    `${res.status} ${res.statusText}`.trim();
  return new VitrineApiError(res.status, code, message, body);
}

function defaultCode(status: number): string {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 422) return "unprocessable";
  return `http_${status}`;
}
