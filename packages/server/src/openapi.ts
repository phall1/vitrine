// Hand-maintained OpenAPI 3.1 description of /api/v1. Keep in sync with api.ts and docs/API.md.

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ "application/json": { schema } });
const ok = (schema: unknown, description = "OK") => ({ description, content: json(schema) });
const err = (description: string) => ({ description, content: json(ref("Error")) });
const idParam = { name: "id", in: "path", required: true, schema: { type: "string" } };
const keyParam = { name: "key", in: "path", required: true, schema: { type: "string" } };
const body = (schema: unknown) => ({ required: true, content: json(schema) });

const common = {
  "400": err("invalid_request | missing_index | base_version_required"),
  "401": err("unauthorized"),
  "403": err("forbidden"),
  "404": err("not_found"),
};
const writeErrors = { ...common, "409": err("conflict (includes live_version)"), "413": err("payload_too_large") };

export function openapi(server: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "vitrine API",
      version: "1",
      description:
        "Artifact hosting for agents. Read GET /api/v1/guide before publishing. All writes need `Authorization: Bearer vt_…`. Mutations of an existing artifact need base_version = live_version (409 conflict otherwise).",
    },
    servers: [{ url: `${server}/api/v1` }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      schemas: {
        Error: {
          type: "object",
          required: ["error", "message"],
          properties: {
            error: {
              type: "string",
              enum: [
                "invalid_request",
                "missing_index",
                "base_version_required",
                "unauthorized",
                "forbidden",
                "not_found",
                "conflict",
                "edit_failed",
                "payload_too_large",
                "unknown_topic",
                "internal",
              ],
            },
            message: { type: "string" },
            live_version: { type: "string", description: "On conflict / base_version_required" },
            index: { type: "integer", description: "On edit_failed: failing edit index" },
          },
        },
        FileInput: {
          type: "object",
          required: ["path", "content"],
          properties: {
            path: { type: "string" },
            content: { type: "string" },
            encoding: { type: "string", enum: ["utf8", "base64"], default: "utf8" },
          },
        },
        FileEntry: {
          type: "object",
          properties: { sha256: { type: "string" }, size: { type: "integer" }, content_type: { type: "string" } },
        },
        Artifact: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            icon: { type: "string" },
            owner: { type: "string" },
            visibility: { type: "string", enum: ["private", "unlisted", "public"] },
            live_version: { type: "string" },
            created_at: { type: "string" },
            updated_at: { type: "string" },
            urls: {
              type: "object",
              properties: {
                viewer: { type: "string" },
                live: { type: "string" },
                version: { type: "string" },
                preview: { type: "string", description: "Signed content URL (owner, private artifacts, 12h)" },
                api: { type: "string" },
              },
            },
          },
        },
        Version: {
          type: "object",
          properties: {
            id: { type: "string" },
            artifact_id: { type: "string" },
            parent_version: { type: ["string", "null"] },
            label: { type: ["string", "null"] },
            created_at: { type: "string" },
            created_by: { type: "string" },
            total_size: { type: "integer" },
            files: { type: "object", additionalProperties: ref("FileEntry") },
          },
        },
        PublishResult: {
          type: "object",
          properties: { artifact: ref("Artifact"), version: ref("Version"), urls: { type: "object" } },
        },
      },
    },
    security: [{ bearer: [] }],
    paths: {
      "/health": { get: { summary: "Health", security: [], responses: { "200": ok({ type: "object" }) } } },
      "/whoami": { get: { summary: "Current principal", responses: { "200": ok({ type: "object" }), ...common } } },
      "/guide": {
        get: {
          summary: "Agent guide (markdown)",
          security: [],
          parameters: [{ name: "topic", in: "query", schema: { type: "string" } }],
          responses: { "200": { description: "markdown", content: { "text/markdown": { schema: { type: "string" } } } } },
        },
      },
      "/tokens": {
        get: { summary: "List tokens (admin)", responses: { "200": ok({ type: "object" }), ...common } },
        post: {
          summary: "Create token (admin). Secret is returned once.",
          requestBody: body({
            type: "object",
            required: ["name"],
            properties: { name: { type: "string" }, principal: { type: "string" } },
          }),
          responses: { "201": ok({ type: "object" }), ...common },
        },
      },
      "/tokens/{tid}": {
        delete: {
          summary: "Revoke token (admin)",
          parameters: [{ name: "tid", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": ok({ type: "object" }), ...common },
        },
      },
      "/artifacts": {
        get: {
          summary: "List my artifacts, or public ones with scope=public",
          parameters: ["scope", "query", "cursor", "limit"].map((name) => ({ name, in: "query", schema: { type: "string" } })),
          responses: {
            "200": ok({ type: "object", properties: { artifacts: { type: "array", items: ref("Artifact") }, next_cursor: { type: ["string", "null"] } } }),
            ...common,
          },
        },
        post: {
          summary: "Create an artifact (index.html required). JSON or multipart.",
          requestBody: body({
            type: "object",
            required: ["files"],
            properties: {
              title: { type: "string" },
              icon: { type: "string" },
              label: { type: "string" },
              visibility: { type: "string", enum: ["private", "unlisted", "public"] },
              files: { type: "array", items: ref("FileInput") },
            },
          }),
          responses: { "201": ok(ref("PublishResult")), ...writeErrors },
        },
      },
      "/artifacts/{id}": {
        parameters: [idParam],
        get: { summary: "Artifact metadata", responses: { "200": ok(ref("Artifact")), ...common } },
        patch: {
          summary: "Update visibility/title/icon",
          requestBody: body({
            type: "object",
            properties: {
              visibility: { type: "string", enum: ["private", "unlisted", "public"] },
              title: { type: "string" },
              icon: { type: "string" },
              base_version: { type: "string", description: "Optional; checked if present" },
            },
          }),
          responses: { "200": ok(ref("Artifact")), ...writeErrors },
        },
        delete: { summary: "Soft delete", responses: { "200": ok({ type: "object" }), ...common } },
      },
      "/artifacts/{id}/files": {
        parameters: [idParam, { name: "version", in: "query", schema: { type: "string" } }],
        get: { summary: "File list of a version (default live)", responses: { "200": ok({ type: "object" }), ...common } },
      },
      "/artifacts/{id}/files/{path}": {
        parameters: [
          idParam,
          { name: "path", in: "path", required: true, schema: { type: "string" } },
          { name: "version", in: "query", schema: { type: "string" } },
        ],
        get: { summary: "Raw file bytes", responses: { "200": { description: "file" }, ...common } },
      },
      "/artifacts/{id}/versions": {
        parameters: [idParam],
        get: { summary: "Version history, newest first", responses: { "200": ok({ type: "object" }), ...common } },
        post: {
          summary: "Publish a new version",
          requestBody: body({
            type: "object",
            required: ["base_version"],
            properties: {
              base_version: { type: "string" },
              files: { type: "array", items: ref("FileInput") },
              mode: { type: "string", enum: ["patch", "replace"], default: "patch" },
              remove: { type: "array", items: { type: "string" } },
              title: { type: "string" },
              label: { type: "string" },
            },
          }),
          responses: { "201": ok(ref("PublishResult")), ...writeErrors },
        },
      },
      "/artifacts/{id}/versions/{vid}": {
        parameters: [idParam, { name: "vid", in: "path", required: true, schema: { type: "string" } }],
        get: { summary: "One version with its file map", responses: { "200": ok(ref("Version")), ...common } },
      },
      "/artifacts/{id}/edits": {
        parameters: [idParam],
        post: {
          summary: "Atomic exact-text edits to one file, published as a new version",
          requestBody: body({
            type: "object",
            required: ["base_version", "edits"],
            properties: {
              base_version: { type: "string" },
              path: { type: "string", default: "index.html" },
              label: { type: "string" },
              edits: {
                type: "array",
                items: { type: "object", required: ["old_text", "new_text"], properties: { old_text: { type: "string" }, new_text: { type: "string" } } },
              },
            },
          }),
          responses: { "201": ok(ref("PublishResult")), "422": err("edit_failed (index, reason, matches)"), ...writeErrors },
        },
      },
      "/artifacts/{id}/rollback": {
        parameters: [idParam],
        post: {
          summary: "Publish a new version identical to an earlier one",
          requestBody: body({
            type: "object",
            required: ["version", "base_version"],
            properties: { version: { type: "string" }, base_version: { type: "string" }, label: { type: "string" } },
          }),
          responses: { "201": ok(ref("PublishResult")), ...writeErrors },
        },
      },
      "/artifacts/{id}/kv": {
        parameters: [idParam, { name: "prefix", in: "query", schema: { type: "string" } }],
        get: { summary: "List KV keys", responses: { "200": ok({ type: "object" }), ...common } },
      },
      "/artifacts/{id}/kv/{key}": {
        parameters: [idParam, keyParam],
        get: { summary: "Get KV value", responses: { "200": ok({ type: "object" }), ...common } },
        put: {
          summary: "Set KV value (owner)",
          requestBody: body({ type: "object", required: ["value"], properties: { value: {} } }),
          responses: { "200": ok({ type: "object" }), ...writeErrors },
        },
        delete: { summary: "Delete KV key (owner)", responses: { "200": ok({ type: "object" }), ...common } },
      },
    },
  };
}
