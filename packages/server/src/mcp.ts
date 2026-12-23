// Remote MCP endpoint (/mcp): stateless streamable HTTP, bearer auth.
// Every tool is a thin call into the /api/v1 routes with the caller's own token.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { SERVER_VERSION } from "./api";

export type ApiCall = (method: string, path: string, body?: unknown) => Promise<Response>;

// Shared rules live here once (sent as server instructions) and in the guide; tool descriptions stay short.
const RULES = [
  "vitrine hosts HTML artifacts. To publish: call publish with files [{path: \"index.html\", content}], then give the user urls.viewer from the result. No other call is needed first.",
  "A HoloRune world (.json with format holorune.world/1) sent as the only file needs no page: it opens in the shared player.",
  "Pages: index.html required; relative paths for your own assets; no external network; they run sandboxed (no cookies/localStorage) and persist state with window.vitrine.storage.",
  "Concurrency: changes to an existing artifact take base_version = its live_version (required for publish and edit; optional for set_visibility and rollback). On 409 conflict, get_artifact and retry on the returned live_version.",
  "New artifacts are private (only the owner can open the link); share only when the user asks. Never build URLs yourself: the public origin may differ from the endpoint you call.",
  "Limits: 32 MiB per file, 64 MiB per version, 256 files; storage values 64 KiB.",
].join("\n");

const fileSchema = z.object({
  path: z.string().describe("Relative path, e.g. index.html or assets/app.js"),
  content: z.string().describe("File content (utf8 text, or base64 when encoding is base64)"),
  encoding: z.enum(["utf8", "base64"]).optional(),
});

const idArg = { id: z.string().describe("Artifact id (uuid)") };
const baseArg = { base_version: z.string().describe("Current live_version") };
const optionalBase = { base_version: z.string().optional().describe("Optional; checked against live_version if given") };
const verboseArg = { verbose: z.boolean().optional().describe("Include the full file manifest (sha256, sizes)") };
const scopeArg = {
  scope: z.enum(["shared", "user"]).optional().describe("shared (default): one namespace per artifact; user: your own namespace"),
};

async function toResult(res: Response) {
  const ct = res.headers.get("content-type") ?? "";
  const text = ct.includes("json") ? JSON.stringify(await res.json()) : await res.text();
  return { content: [{ type: "text" as const, text }], isError: !res.ok };
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

const enc = encodeURIComponent;
const qs = (q: Record<string, string | boolean | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== false) p.set(k, v === true ? "1" : v);
  const s = p.toString();
  return s ? `?${s}` : "";
};
const encPath = (p: string) => p.split("/").map(enc).join("/");

export function buildMcpServer(call: ApiCall): McpServer {
  const server = new McpServer({ name: "vitrine", version: SERVER_VERSION }, { instructions: RULES });

  server.registerTool(
    "guide",
    {
      description: "Details beyond these instructions, one topic at a time: storage, editing, errors, visibility, limits. Not needed for a plain publish.",
      inputSchema: { topic: z.string().optional().describe("Section slug; omit for the short version with the topic list; \"all\" for everything") },
      annotations: { readOnlyHint: true },
    },
    async ({ topic }) => toResult(await call("GET", `/api/v1/guide${topic ? `?topic=${enc(topic)}` : ""}`)),
  );

  server.registerTool(
    "list_artifacts",
    {
      description: "List your artifacts (scope=mine) or public ones (scope=public), newest first.",
      inputSchema: {
        scope: z.enum(["mine", "public"]).optional(),
        query: z.string().optional().describe("Title substring filter"),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(a)) if (v !== undefined) q.set(k, String(v));
      return toResult(await call("GET", `/api/v1/artifacts?${q}`));
    },
  );

  server.registerTool(
    "get_artifact",
    {
      description: "Artifact metadata: title, visibility, live_version, urls. No content.",
      inputSchema: idArg,
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => toResult(await call("GET", `/api/v1/artifacts/${enc(id)}`)),
  );

  server.registerTool(
    "read_artifact",
    {
      description: "Read one file (default index.html, live version) plus the version's file list.",
      inputSchema: {
        ...idArg,
        path: z.string().optional().describe("File path, default index.html"),
        version: z.string().optional().describe("Version id, default live"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id, path = "index.html", version }) => {
      const vq = version ? `?version=${enc(version)}` : "";
      const list = await call("GET", `/api/v1/artifacts/${enc(id)}/files${vq}`);
      if (!list.ok) return toResult(list);
      const meta = (await list.json()) as { version: string; files: Record<string, { size: number; content_type: string }> };
      const file = await call("GET", `/api/v1/artifacts/${enc(id)}/files/${encPath(path)}?version=${enc(meta.version)}`);
      if (!file.ok) return toResult(file);
      const ct = meta.files[path]?.content_type ?? "";
      const body = /^text\/|json|javascript|xml|svg/.test(ct)
        ? await file.text()
        : `[binary ${ct}, ${meta.files[path]?.size} bytes — not shown]`;
      const header = `version: ${meta.version}\npath: ${path}\nfiles: ${Object.keys(meta.files).join(", ")}\n---\n`;
      return textResult(header + body);
    },
  );

  server.registerTool(
    "publish",
    {
      description:
        'Create an artifact (omit id) or publish a new version (id + base_version). mode "patch" (default) overlays files on the base version; "replace" makes them the whole version. To make a new artifact shareable from the start, pass visibility on create; to change an existing artifact\'s visibility use set_visibility. Returns {artifact, version, urls}.',
      inputSchema: {
        id: z.string().optional().describe("Existing artifact id; omit to create"),
        base_version: z.string().optional().describe("Required with id: current live_version"),
        title: z.string().optional(),
        icon: z.string().optional().describe("One short word, e.g. chart"),
        files: z.array(fileSchema).describe("Files to write; a new artifact must include index.html, or be one HoloRune world"),
        mode: z.enum(["patch", "replace"]).optional(),
        remove: z.array(z.string()).optional().describe("Paths to delete (patch mode)"),
        label: z.string().optional().describe("Short version label"),
        visibility: z.enum(["private", "unlisted", "public"]).optional().describe("Create only; default private"),
        ...verboseArg,
      },
    },
    async ({ id, verbose, ...rest }) =>
      toResult(
        id
          ? await call("POST", `/api/v1/artifacts/${enc(id)}/versions${qs({ verbose })}`, rest)
          : await call("POST", `/api/v1/artifacts${qs({ verbose })}`, rest),
      ),
  );

  server.registerTool(
    "edit",
    {
      description:
        "Exact-text replacements in one file (default index.html), published as a new version. Edits apply in order; each old_text must match exactly once at that point, else nothing is published (422 names the failing edit).",
      inputSchema: {
        ...idArg,
        ...baseArg,
        path: z.string().optional(),
        edits: z.array(z.object({ old_text: z.string(), new_text: z.string() })).min(1),
        label: z.string().optional(),
        ...verboseArg,
      },
    },
    async ({ id, verbose, ...rest }) => toResult(await call("POST", `/api/v1/artifacts/${enc(id)}/edits${qs({ verbose })}`, rest)),
  );

  server.registerTool(
    "list_versions",
    {
      description: "List an artifact's versions, newest first, with labels and the live_version.",
      inputSchema: idArg,
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => toResult(await call("GET", `/api/v1/artifacts/${enc(id)}/versions`)),
  );

  server.registerTool(
    "rollback",
    {
      description: "Make an earlier version live again by publishing a new version with its files.",
      inputSchema: { ...idArg, version: z.string().describe("Version id to restore"), ...optionalBase, ...verboseArg },
    },
    async ({ id, verbose, ...rest }) => toResult(await call("POST", `/api/v1/artifacts/${enc(id)}/rollback${qs({ verbose })}`, rest)),
  );

  server.registerTool(
    "set_visibility",
    {
      description:
        "Change an existing artifact's visibility: private (owner only), unlisted (anyone with the link), public (also listed in /explore). Only when the user asks to share.",
      inputSchema: { ...idArg, visibility: z.enum(["private", "unlisted", "public"]), ...optionalBase },
    },
    async ({ id, ...rest }) => toResult(await call("PATCH", `/api/v1/artifacts/${enc(id)}`, rest)),
  );

  server.registerTool(
    "delete_artifact",
    {
      description: "Soft-delete an artifact. Only when the user explicitly asks.",
      inputSchema: idArg,
      annotations: { destructiveHint: true },
    },
    async ({ id }) => toResult(await call("DELETE", `/api/v1/artifacts/${enc(id)}`)),
  );

  const kvPath = (id: string, key: string, scope?: string) => `/api/v1/artifacts/${enc(id)}/kv/${enc(key)}${qs({ scope })}`;

  server.registerTool(
    "kv_get",
    {
      description: "Read a storage value (the store pages reach via window.vitrine.storage).",
      inputSchema: { ...idArg, key: z.string(), ...scopeArg },
      annotations: { readOnlyHint: true },
    },
    async ({ id, key, scope }) => toResult(await call("GET", kvPath(id, key, scope))),
  );

  server.registerTool(
    "kv_set",
    {
      description: "Write a JSON storage value (≤64 KiB).",
      inputSchema: { ...idArg, key: z.string(), value: z.any().describe("Any JSON value"), ...scopeArg },
    },
    async ({ id, key, value, scope }) => toResult(await call("PUT", kvPath(id, key, scope), { value })),
  );

  server.registerTool(
    "kv_incr",
    {
      description: "Atomically add delta (default 1) to a numeric storage value; a missing key starts at 0. Returns the new value.",
      inputSchema: { ...idArg, key: z.string(), delta: z.number().optional(), ...scopeArg },
    },
    async ({ id, key, delta, scope }) => toResult(await call("POST", kvPath(id, key, scope), { op: "incr", delta })),
  );

  server.registerTool(
    "kv_delete",
    {
      description: "Delete a storage key.",
      inputSchema: { ...idArg, key: z.string(), ...scopeArg },
      annotations: { destructiveHint: true },
    },
    async ({ id, key, scope }) => toResult(await call("DELETE", kvPath(id, key, scope))),
  );

  server.registerTool(
    "kv_list",
    {
      description: "List storage keys, optionally by prefix.",
      inputSchema: { ...idArg, prefix: z.string().optional(), ...scopeArg },
      annotations: { readOnlyHint: true },
    },
    async ({ id, prefix, scope }) => toResult(await call("GET", `/api/v1/artifacts/${enc(id)}/kv${qs({ prefix, scope })}`)),
  );

  return server;
}

export async function handleMcp(req: Request, call: ApiCall): Promise<Response> {
  const server = buildMcpServer(call);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 100 * 1024 * 1024,
  });
  await server.connect(transport);
  return transport.handleRequest(req);
}
