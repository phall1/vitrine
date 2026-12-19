import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
import { LIMITS, type FileInput } from "@vitrine/shared";
import { UsageError } from "./errors";

export interface CollectedFile extends FileInput {
  encoding: "utf8" | "base64";
  size: number;
}

export interface Collection {
  kind: "file" | "dir";
  files: CollectedFile[];
  totalBytes: number;
}

/** Skip dotfiles/dot-directories and node_modules anywhere in the tree. */
export function isIgnored(name: string): boolean {
  return name.startsWith(".") || name === "node_modules";
}

/** True when bytes are valid UTF-8 text without NUL bytes. */
export function isText(bytes: Uint8Array): boolean {
  if (bytes.subarray(0, 8192).includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function encodeFile(path: string, bytes: Uint8Array): CollectedFile {
  const size = bytes.byteLength;
  if (isText(bytes)) {
    return { path, content: new TextDecoder().decode(bytes), encoding: "utf8", size };
  }
  return { path, content: Buffer.from(bytes).toString("base64"), encoding: "base64", size };
}

function walk(root: string, dir: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (isIgnored(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(root, full, out);
    else if (e.isFile() || (e.isSymbolicLink() && statSync(full).isFile())) out.push(full);
  }
}

/** Relative file paths (posix separators) a directory publish would upload. */
export function listDir(root: string): string[] {
  const out: string[] = [];
  walk(root, root, out);
  return out.map((f) => relative(root, f).split(sep).join("/"));
}

/**
 * Target path for a single-file publish: `--path` wins, otherwise any .html/.htm
 * file becomes index.html (the artifact entry point) and other files keep their name.
 */
export function singleFileTarget(file: string, explicit?: string): string {
  if (explicit) return explicit.replace(/^\/+/, "");
  const ext = extname(file).toLowerCase();
  return ext === ".html" || ext === ".htm" ? "index.html" : basename(file);
}

export function collect(target: string, opts: { path?: string } = {}): Collection {
  let st;
  try {
    st = statSync(target);
  } catch {
    throw new UsageError(`no such file or directory: ${target}`);
  }
  let files: CollectedFile[];
  let kind: Collection["kind"];
  if (st.isDirectory()) {
    if (opts.path) throw new UsageError("--path only applies when publishing a single file");
    kind = "dir";
    files = listDir(target).map((rel) => encodeFile(rel, readFileSync(join(target, rel))));
  } else {
    kind = "file";
    files = [encodeFile(singleFileTarget(target, opts.path), readFileSync(target))];
  }
  checkLimits(files);
  return { kind, files, totalBytes: files.reduce((n, f) => n + f.size, 0) };
}

export function checkLimits(files: CollectedFile[]): void {
  if (files.length === 0) throw new UsageError("nothing to publish (no files found; dotfiles and node_modules are skipped)");
  if (files.length > LIMITS.maxFiles) {
    throw new UsageError(`too many files: ${files.length} (limit ${LIMITS.maxFiles} per version)`);
  }
  let total = 0;
  for (const f of files) {
    if (f.size > LIMITS.maxFileBytes) throw new UsageError(`${f.path} is ${mib(f.size)} (limit 32 MiB per file)`);
    total += f.size;
  }
  if (total > LIMITS.maxVersionBytes) throw new UsageError(`version is ${mib(total)} (limit 64 MiB per version)`);
}

const mib = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`;

/** <title> of an HTML document, if any. */
export function htmlTitle(html: string): string | undefined {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const t = m?.[1]?.replace(/\s+/g, " ").trim();
  return t ? decodeEntities(t) : undefined;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}
