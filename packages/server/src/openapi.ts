// Hand-maintained OpenAPI 3.1 description of /api/v1. Keep in sync with api.ts and docs/API.md.

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ "application/json": { schema } });
const ok = (schema: unknown, description = "OK") => ({ description, content: json(schema) });
const err = (description: string) => ({ description, content: json(ref("Error")) });
const idParam = { name: "id", in: "path", required: true, schema: { type: "string" } };
const keyParam = { name: "key", in: "path", required: true, schema: { type: "string" }, description: "URL-encoded; may contain /" };
const scopeParam = {
  name: "scope",
  in: "query",
  schema: { type: "string", enum: ["shared", "user"], default: "shared" },
  description: "shared: one namespace per artifact (anonymous read-only). user: the caller's own namespace (identified callers only).",
};
const verboseParam = { name: "verbose", in: "query", schema: { type: "string", enum: ["1"] }, description: "Return the full file manifest in version" };
const obj = (properties: Record<string, unknown>, required?: string[]) => ({ type: "object", properties, ...(required ? { required } : {}) });
const str = { type: "string" };
const nullableStr = { type: ["string", "null"] };
const body = (schema: unknown) => ({ required: true, content: json(schema) });
const formOrJson = (schema: unknown) => ({ content: { "application/x-www-form-urlencoded": { schema }, ...json(schema) } });
/** Publish bodies: JSON, or multipart with the same fields plus one part per file. */
const publishBody = (schema: { type: string; required?: string[]; properties: Record<string, unknown> }) => {
  const { files: _files, ...fields } = schema.properties;
  const file = { type: "string", format: "binary", description: "The page: an .html file sent as `file` becomes index.html. A HoloRune world sent alone becomes world.json and opens in the shared player. Send other files under their path as the field name." };
  return { required: true, content: { "multipart/form-data": { schema: { type: "object", required: (schema.required ?? []).filter((name) => name !== "files"), properties: { file, ...fields } } }, ...json(schema) } };
};

const common = {
  "400": err("invalid_request | invalid_content_type | missing_index | base_version_required"),
  "401": err("unauthorized"),
  "403": err("forbidden"),
  "404": err("not_found"),
};
const writeErrors = { ...common, "409": err("conflict (includes live_version)"), "413": err("payload_too_large") };
const kvWriteErrors = { ...common, "403": err("read_only (anonymous write to shared scope) | forbidden"), "413": err("payload_too_large") };

export function openapi(server: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "vitrine API",
      version: "1",
      description:
        "Artifact hosting for agents. All writes need `Authorization: Bearer <token>`; to get one, POST /oauth/device and have a person approve it (GET /api/v1 shows how). Mutations of an existing artifact need base_version = live_version (409 conflict otherwise).",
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
                "invalid_content_type",
                "missing_index",
                "base_version_required",
                "unauthorized",
                "forbidden",
                "not_found",
                "conflict",
                "edit_failed",
                "payload_too_large",
                "read_only",
                "not_a_number",
                "unknown_topic",
                "misdirected",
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
            content_type: {
              type: "string",
              description: "Optional media type override (type/subtype; params); default from the extension. Invalid → 400 invalid_content_type",
            },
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
        Urls: obj({
          viewer: { type: "string", description: "Share this: the viewer page on the app origin" },
          live: { type: "string", description: "Raw content of the live version (content origin)" },
          version: { type: "string", description: "Raw content pinned to live_version" },
          preview: { type: "string", description: "Signed content URL (owner, private artifacts, 12h)" },
          api: str,
        }),
        VersionSummary: obj({
          id: str,
          parent_version: nullableStr,
          label: nullableStr,
          created_at: str,
          created_by: str,
          file_count: { type: "integer" },
          total_size: { type: "integer" },
        }),
        PublishResult: {
          type: "object",
          description: "urls appear once, at the top level. version is a VersionSummary unless ?verbose=1 (then a Version with files).",
          properties: {
            artifact: { allOf: [ref("Artifact")], description: "Artifact without urls" },
            version: { oneOf: [ref("VersionSummary"), ref("Version")] },
            urls: ref("Urls"),
          },
        },
        EditFailed: {
          allOf: [
            ref("Error"),
            obj({
              error: { const: "edit_failed" },
              index: { type: "integer", description: "Index of the failing edit" },
              reason: { type: "string", enum: ["not_found", "ambiguous"] },
              matches: { type: "integer" },
              path: str,
            }),
          ],
        },
        ArtifactList: obj({ artifacts: { type: "array", items: ref("Artifact") }, next_cursor: nullableStr }),
        FileList: obj({ artifact_id: str, version: str, files: { type: "object", additionalProperties: ref("FileEntry") } }),
        VersionList: obj({
          artifact_id: str,
          live_version: str,
          versions: { type: "array", items: ref("VersionSummary") },
        }),
        ViewerVersion: obj({ id: str, label: nullableStr, created_at: str }),
        ViewerData: obj(
          {
            artifact: {
              type: "object",
              properties: {
                id: str,
                title: str,
                icon: str,
                owner: str,
                visibility: { type: "string", enum: ["private", "unlisted", "public"] },
                live_version: str,
                created_at: str,
                updated_at: str,
              },
            },
            version: ref("ViewerVersion"),
            versions: { type: "array", items: ref("ViewerVersion") },
            src: { type: "string", description: "Content URL to frame: <content>/a/<id>/<seg>/ (signed segment for private artifacts)" },
            sandbox: { type: "string", description: "iframe sandbox attribute value (never includes allow-same-origin)" },
            viewer: obj({
              id: nullableStr,
              isOwner: { type: "boolean" },
              canWrite: { type: "boolean" },
            }),
            vn: { type: "string", description: "Per-load storage-bridge nonce; append as ?vn= to src inside the frame" },
            urls: obj({ viewer: str, raw: str }),
          },
          ["artifact", "version", "versions", "src", "sandbox", "viewer", "vn", "urls"],
        ),
        Deleted: obj({ deleted: { type: "boolean" }, id: str }),
        Health: obj({ ok: { type: "boolean" }, version: str }),
        Whoami: obj({ principal: str, via: { type: "string", enum: ["token", "bootstrap", "cookie", "tailscale", "access", "header", "agent"] }, admin: { type: "boolean" } }),
        Token: obj({ id: str, token: { type: "string", description: "Secret; shown once" }, principal: str, name: str, created_at: str }),
        TokenList: obj({
          tokens: { type: "array", items: obj({ id: str, principal: str, name: str, created_at: str, revoked_at: nullableStr }) },
          agents: {
            type: "array",
            description: "Tokens people approved for agents; never admin",
            items: obj({ id: str, principal: str, name: str, created_at: str, expires_at: str, revoked_at: nullableStr }),
          },
        }),
        OAuthError: obj({ error: str, error_description: str, message: str }, ["error"]),
        KvValue: obj({ key: str, scope: { type: "string", enum: ["shared", "user"] }, value: {}, updated_at: nullableStr, found: { type: "boolean" } }),
        KvWrite: obj({ key: str, scope: { type: "string", enum: ["shared", "user"] }, value: {}, updated_at: str }),
        KvDeleted: obj({ deleted: { type: "boolean" }, key: str, scope: { type: "string", enum: ["shared", "user"] } }),
        KvList: obj({
          artifact_id: str,
          scope: { type: "string", enum: ["shared", "user"] },
          keys: { type: "array", items: obj({ key: str, size: { type: "integer" }, updated_at: str }) },
        }),
      },
    },
    security: [{ bearer: [] }],
    paths: {
      "/health": { get: { summary: "Health", security: [], responses: { "200": ok(ref("Health")) } } },
      "/whoami": { get: { summary: "Current principal", responses: { "200": ok(ref("Whoami")), ...common } } },
      "/guide": {
        get: {
          summary: "Agent guide (markdown)",
          security: [],
          parameters: [{ name: "topic", in: "query", schema: { type: "string" } }],
          responses: {
            "200": {
              description: "markdown (or {topics, text} with format=json)",
              content: { "text/markdown": { schema: str }, "application/json": { schema: obj({ topics: { type: "array", items: str }, text: str }) } },
            },
            "404": err("unknown_topic (includes topics)"),
          },
        },
      },
      "/oauth/device": {
        post: {
          summary: "Ask for access (RFC 8628). Show the person verification_uri_complete and user_code, then poll /oauth/token.",
          security: [],
          requestBody: formOrJson(obj({ client_name: { type: "string", description: "Your name, shown to the person deciding" }, client_id: str })),
          responses: {
            "200": ok(
              obj({
                device_code: { type: "string", description: "Secret; poll with it" },
                user_code: str,
                verification_uri: str,
                verification_uri_complete: str,
                expires_in: { type: "integer" },
                interval: { type: "integer" },
              }),
            ),
            "429": err("rate_limited (includes retry_after)"),
          },
        },
      },
      "/oauth/token": {
        post: {
          summary: "Collect a token: an approved device_code, or an authorization code with its PKCE verifier",
          security: [],
          requestBody: formOrJson(
            obj({ grant_type: { type: "string", enum: ["urn:ietf:params:oauth:grant-type:device_code", "authorization_code"] }, device_code: str, code: str, code_verifier: str, client_id: str, redirect_uri: str, resource: str }, [
              "grant_type",
            ]),
          ),
          responses: {
            "200": ok(obj({ access_token: str, token_type: str, expires_in: { type: "integer" }, scope: str, principal: str, name: str })),
            "400": {
              description: "authorization_pending | slow_down | access_denied | expired_token | invalid_grant | invalid_request | invalid_target | unsupported_grant_type",
              content: json(ref("OAuthError")),
            },
          },
        },
      },
      "/oauth/register": {
        post: {
          summary: "Dynamic client registration (RFC 7591), for MCP clients",
          security: [],
          requestBody: body(obj({ client_name: str, redirect_uris: { type: "array", items: str } }, ["redirect_uris"])),
          responses: { "201": ok(obj({ client_id: str, client_name: str, redirect_uris: { type: "array", items: str } })), "400": { description: "invalid_redirect_uri", content: json(ref("OAuthError")) } },
        },
      },
      "/tokens": {
        get: { summary: "List tokens (admin)", responses: { "200": ok(ref("TokenList")), ...common } },
        post: {
          summary: "Create token (admin). Secret is returned once.",
          requestBody: body({
            type: "object",
            required: ["name"],
            properties: { name: { type: "string" }, principal: { type: "string" } },
          }),
          responses: { "201": ok(ref("Token")), ...common },
        },
      },
      "/tokens/{tid}": {
        delete: {
          summary: "Revoke token (admin)",
          parameters: [{ name: "tid", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": ok(obj({ revoked: { type: "boolean" }, id: str })), ...common },
        },
      },
      "/artifacts": {
        get: {
          summary: "List my artifacts, or public ones with scope=public",
          parameters: ["scope", "query", "cursor", "limit"].map((name) => ({ name, in: "query", schema: { type: "string" } })),
          responses: {
            "200": ok(ref("ArtifactList")),
            ...common,
          },
        },
        post: {
          summary: "Create an artifact. Shortest form: curl -F file=@page.html",
          parameters: [verboseParam],
          requestBody: publishBody({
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
        delete: { summary: "Soft delete", responses: { "200": ok(ref("Deleted")), ...common } },
      },
      "/artifacts/{id}/viewer": {
        parameters: [idParam, { name: "version", in: "query", schema: { type: "string" } }],
        get: {
          summary: "Viewer bootstrap: signed content URL, bridge nonce, viewer identity and version list",
          security: [{}, { bearer: [] }],
          responses: { "200": ok(ref("ViewerData")), ...common },
        },
      },
      "/artifacts/{id}/files": {
        parameters: [idParam, { name: "version", in: "query", schema: { type: "string" } }],
        get: { summary: "File list of a version (default live)", responses: { "200": ok(ref("FileList")), ...common } },
      },
      "/artifacts/{id}/files/{path}": {
        parameters: [
          idParam,
          { name: "path", in: "path", required: true, schema: { type: "string" } },
          { name: "version", in: "query", schema: { type: "string" } },
        ],
        get: {
          summary: "Raw file bytes (sandbox CSP, Content-Disposition: attachment)",
          responses: { "200": { description: "file bytes; X-Vitrine-Version header", content: { "*/*": { schema: { type: "string", format: "binary" } } } }, ...common },
        },
      },
      "/artifacts/{id}/versions": {
        parameters: [idParam],
        get: { summary: "Version history, newest first", responses: { "200": ok(ref("VersionList")), ...common } },
        post: {
          summary: "Publish a new version",
          parameters: [verboseParam],
          requestBody: publishBody({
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
          parameters: [verboseParam],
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
          responses: {
            "201": ok(ref("PublishResult")),
            "422": { description: "edit_failed: an old_text matched 0 or 2+ times; nothing was published", content: json(ref("EditFailed")) },
            ...writeErrors,
          },
        },
      },
      "/artifacts/{id}/rollback": {
        parameters: [idParam],
        post: {
          summary: "Publish a new version identical to an earlier one",
          parameters: [verboseParam],
          requestBody: body({
            type: "object",
            required: ["version"],
            properties: {
              version: { type: "string" },
              base_version: { type: "string", description: "Optional (advisory); checked if present, else the live version is used" },
              label: { type: "string" },
            },
          }),
          responses: { "201": ok(ref("PublishResult")), ...writeErrors },
        },
      },
      "/artifacts/{id}/kv": {
        parameters: [idParam, { name: "prefix", in: "query", schema: str }, scopeParam],
        get: { summary: "List storage keys", security: [], responses: { "200": ok(ref("KvList")), ...common } },
      },
      "/artifacts/{id}/kv/{key}": {
        parameters: [idParam, keyParam, scopeParam],
        get: {
          summary: "Get a storage value (404 if missing, or found:false with optional=1)",
          security: [],
          parameters: [{ name: "optional", in: "query", schema: { type: "string", enum: ["1"] } }],
          responses: { "200": ok(ref("KvValue")), ...common },
        },
        put: {
          summary: "Set a storage value (owner or any identified viewer)",
          requestBody: body({ type: "object", required: ["value"], properties: { value: {} } }),
          responses: { "200": ok(ref("KvWrite")), ...kvWriteErrors },
        },
        post: {
          summary: "Atomic increment: adds delta (default 1); a missing key starts at 0",
          requestBody: body({ type: "object", required: ["op"], properties: { op: { const: "incr" }, delta: { type: "number", default: 1 } } }),
          responses: { "200": ok(ref("KvWrite")), "409": err("not_a_number (existing value is not a number)"), ...kvWriteErrors },
        },
        delete: { summary: "Delete a storage key", responses: { "200": ok(ref("KvDeleted")), ...kvWriteErrors } },
      },
    },
  };
}
