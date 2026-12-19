// Remote MCP endpoint (/mcp): stateless streamable HTTP, bearer auth.
// Every tool is a thin call into the /api/v1 routes with the caller's own token.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { SERVER_VERSION } from "./api";

export type ApiCall = (method: string, path: string, body?: unknown) => Promise<Response>;

const RULES = `Rules: artifacts are self-contained HTML (index.html required; relative paths for assets; no reliance on external network). Content runs sandboxed in an opaque origin: no cookies, no localStorage/sessionStorage, no same-origin APIs; persist state with window.vitrine.storage (get/set/list/delete, owner-writable KV). Every change needs base_version = the current live_version (optimistic concurrency): on a 409 conflict, re-read with get_artifact and retry on the new live_version. Limits: 32 MiB per file, 64 MiB per version, 256 files. Call guide first if unsure.`;

const fileSchema = z.object({
  path: z.string().describe("Relative path, e.g. index.html or assets/app.js"),
  content: z.string().describe("File content (utf8 text, or base64 when encoding is base64)"),
  encoding: z.enum(["utf8", "base64"]).optional(),
});

const idArg = { id: z.string().describe("Artifact id (uuid)") };
const baseArg = {
  base_version: z.string().describe("The artifact's current live_version (from get_artifact or your last publish)"),
};

async function toResult(res: Response) {
  const ct = res.headers.get("content-type") ?? "";
  const text = ct.includes("json") ? JSON.stringify(await res.json(), null, 2) : await res.text();
  return { content: [{ type: "text" as const, text }], isError: !res.ok };
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

const enc = encodeURIComponent;
const encPath = (p: string) => p.split("/").map(enc).join("/");

export function buildMcpServer(call: ApiCall): McpServer {
  const server = new McpServer({ name: "vitrine", version: SERVER_VERSION }, { instructions: RULES });

  server.registerTool(
    "guide",
    {
      description: `Read the vitrine publishing guide (markdown). Read it before your first publish. ${RULES}`,
      inputSchema: { topic: z.string().optional().describe("Optional section slug; omit for the whole guide") },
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
      description: "Get artifact metadata: title, visibility, live_version (use as base_version), urls. No content.",
      inputSchema: idArg,
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => toResult(await call("GET", `/api/v1/artifacts/${enc(id)}`)),
  );

  server.registerTool(
    "read_artifact",
    {
      description:
        "Read a file of an artifact (default index.html at the live version). Also returns the file list so you can read others.",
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
      description: `Create a new artifact (omit id) or publish a new version of an existing one (give id + base_version). mode "patch" (default) merges files into the base version; "replace" makes the given files the whole version. Returns artifact, version and urls (viewer = shareable page). New artifacts are private. ${RULES}`,
      inputSchema: {
        id: z.string().optional().describe("Existing artifact id; omit to create"),
        base_version: z.string().optional().describe("Required with id: the current live_version"),
        title: z.string().optional(),
        icon: z.string().optional().describe("One short word, e.g. chart"),
        files: z.array(fileSchema).describe("Files to write; a new artifact must include index.html"),
        mode: z.enum(["patch", "replace"]).optional(),
        remove: z.array(z.string()).optional().describe("Paths to delete (patch mode)"),
        label: z.string().optional().describe("Short version label"),
        visibility: z.enum(["private", "unlisted", "public"]).optional().describe("Only on create; default private"),
      },
    },
    async ({ id, ...rest }) =>
      toResult(
        id
          ? await call("POST", `/api/v1/artifacts/${enc(id)}/versions`, rest)
          : await call("POST", "/api/v1/artifacts", rest),
      ),
  );

  server.registerTool(
    "edit",
    {
      description:
        "Apply exact-text replacements to one file (default index.html) and publish the result as a new version. Each old_text must occur exactly once at the time it is applied (edits apply in order); if any edit fails nothing is published and the error names the failing edit index. Needs base_version = live_version.",
      inputSchema: {
        ...idArg,
        ...baseArg,
        path: z.string().optional(),
        edits: z.array(z.object({ old_text: z.string(), new_text: z.string() })).min(1),
        label: z.string().optional(),
      },
    },
    async ({ id, ...rest }) => toResult(await call("POST", `/api/v1/artifacts/${enc(id)}/edits`, rest)),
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
      description:
        "Make an earlier version live again. Creates a new version whose files equal the target version's. Needs base_version = live_version.",
      inputSchema: { ...idArg, version: z.string().describe("Version id to restore"), ...baseArg },
    },
    async ({ id, ...rest }) => toResult(await call("POST", `/api/v1/artifacts/${enc(id)}/rollback`, rest)),
  );

  server.registerTool(
    "set_visibility",
    {
      description:
        "Change who can view: private (owner only), unlisted (anyone with the link), public (anyone; listed in /explore). Only do this when the user asks to share.",
      inputSchema: {
        ...idArg,
        visibility: z.enum(["private", "unlisted", "public"]),
        base_version: z.string().optional().describe("Optional; checked if given"),
      },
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

  server.registerTool(
    "kv_get",
    {
      description: "Read a value from the artifact's KV store (the same store window.vitrine.storage uses).",
      inputSchema: { ...idArg, key: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ id, key }) => toResult(await call("GET", `/api/v1/artifacts/${enc(id)}/kv/${enc(key)}`)),
  );

  server.registerTool(
    "kv_set",
    {
      description: "Write a JSON value (≤64 KiB) to the artifact's KV store. Owner only.",
      inputSchema: { ...idArg, key: z.string(), value: z.any().describe("Any JSON value") },
    },
    async ({ id, key, value }) => toResult(await call("PUT", `/api/v1/artifacts/${enc(id)}/kv/${enc(key)}`, { value })),
  );

  server.registerTool(
    "kv_list",
    {
      description: "List keys in the artifact's KV store, optionally by prefix.",
      inputSchema: { ...idArg, prefix: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ id, prefix }) =>
      toResult(await call("GET", `/api/v1/artifacts/${enc(id)}/kv${prefix ? `?prefix=${enc(prefix)}` : ""}`)),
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
