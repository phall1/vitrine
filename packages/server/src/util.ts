// Small shared helpers: errors, ids, hashing, encoding, content types, edits.
import type { Context } from "hono";

export const LIMITS = {
  maxFileBytes: 32 * 1024 * 1024,
  maxVersionBytes: 64 * 1024 * 1024,
  maxFiles: 256,
  maxPathLength: 512,
  maxTitleLength: 200,
  maxLabelLength: 200,
  maxKvValueBytes: 64 * 1024,
  maxKvKeyLength: 256,
  maxKvKeysPerArtifact: 1000,
  maxEditsPerRequest: 100,
} as const;

/** Error with a stable machine code; rendered as {error, message, ...extra}. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const bad = (message: string, extra?: Record<string, unknown>) =>
  new ApiError(400, "invalid_request", message, extra);
export const notFound = (what = "artifact") => new ApiError(404, "not_found", `${what} not found`);

/** Parses a JSON object request body or throws 400 invalid_request. */
export async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw bad("request body must be valid JSON (to upload a file as it is, use multipart: curl -F file=@page.html)");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("request body must be a JSON object");
  return body as Record<string, unknown>;
}

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function ulid(now = Date.now()): string {
  let t = now;
  let ts = "";
  for (let i = 0; i < 10; i++) {
    ts = B32[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  const r = crypto.getRandomValues(new Uint8Array(16));
  let rs = "";
  for (const b of r) rs += B32[b % 32];
  return ts + rs;
}

export const newVersionId = () => `v_${ulid()}`;
export const nowIso = () => new Date().toISOString();

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

export function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return b64Decode(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

export function b64Decode(s: string): Uint8Array {
  const bin = atob(s.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64Encode(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

export function randomToken(prefix: string, bytes = 32): string {
  return prefix + b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  pdf: "application/pdf",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
};

export function contentTypeFor(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return TYPES[ext] ?? "application/octet-stream";
}

export function isTextType(ct: string): boolean {
  return /^text\/|json|javascript|xml|svg/.test(ct);
}

/** Validates an artifact-relative file path; returns it normalized or throws. */
export function validatePath(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) throw bad("file path must be a non-empty string");
  const path = raw.replace(/^\.\//, "");
  const invalid =
    path.length > LIMITS.maxPathLength ||
    path.startsWith("/") ||
    path.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(path) ||
    path.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
  if (invalid) throw bad(`invalid file path: ${JSON.stringify(raw)}`, { path: raw });
  return path;
}

export type Edit = { old_text: string; new_text: string };
export type EditResult =
  | { ok: true; text: string }
  | { ok: false; index: number; reason: "not_found" | "ambiguous"; matches: number };

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) count++;
  return count;
}

/** Applies edits in order; each old_text must match exactly once at application time. */
export function applyEdits(text: string, edits: Edit[]): EditResult {
  let current = text;
  for (const [index, edit] of edits.entries()) {
    const matches = countOccurrences(current, edit.old_text);
    if (matches !== 1) {
      return { ok: false, index, reason: matches === 0 ? "not_found" : "ambiguous", matches };
    }
    const at = current.indexOf(edit.old_text);
    current = current.slice(0, at) + edit.new_text + current.slice(at + edit.old_text.length);
  }
  return { ok: true, text: current };
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Whether an on/off setting is on. */
export const truthy = (v?: string) => v === "1" || v === "true" || v === "yes";
