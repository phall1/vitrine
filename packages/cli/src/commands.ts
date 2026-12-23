import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, extname, resolve, sep } from "node:path";
import {
  STORAGE_SCOPES,
  VISIBILITIES,
  VitrineApiError,
  VitrineClient,
  artifactOf,
  htmlTitle,
  isHoloruneWorld,
  listOf,
  nextCursor,
  urlsOf,
  versionIdOf,
  type AccessGranted,
  type Artifact,
  type PublishMode,
  type StorageScope,
  type TextEdit,
  type Version,
  type Visibility,
} from "@vitrine/shared";
import { writeConfig, readConfig, type PendingLogin } from "./config";
import { collect, type Collection } from "./files";
import { AuthError, UsageError } from "./errors";
import { str, strs, type OptionSpecs, type ParsedValues } from "./args";
import type { Ctx } from "./context";

export interface CommandDef {
  name: string;
  summary: string;
  usage: string;
  description?: string;
  options: OptionSpecs;
  examples?: string[];
  /** Positional count bounds (after the command word). */
  args: [min: number, max: number];
  run(ctx: Ctx, pos: string[], v: ParsedValues): Promise<void>;
}

// ---------------------------------------------------------------- helpers

async function liveVersion(ctx: Ctx, id: string): Promise<string> {
  const art = artifactOf(await ctx.client().getArtifact(id));
  if (!art?.live_version) throw new Error(`server returned no live_version for ${id}`);
  return art.live_version;
}

/**
 * --base for share/rollback is advisory: when given the server checks it; when omitted the CLI
 * fetches the live version so the change still can't race an unseen publish, and says so.
 */
async function advisoryBase(ctx: Ctx, v: ParsedValues, id: string): Promise<string> {
  const given = str(v.base);
  if (given) return given;
  const live = await liveVersion(ctx, id);
  if (!ctx.json) ctx.io.stderr(`note: no --base given; using live version ${live} fetched from the server\n`);
  return live;
}

/** URL lines exactly as the server returned them (its public origin may differ from --url). */
function urlLines(res: unknown, pad = 9): string[] {
  const urls = urlsOf(res);
  const raw = urls.preview ?? urls.live;
  return [
    urls.viewer ? `${"viewer:".padEnd(pad)}${urls.viewer}` : undefined,
    raw ? `${(urls.preview ? "preview:" : "raw:").padEnd(pad)}${raw}` : undefined,
  ].filter((l): l is string => !!l);
}

function publishedSummary(res: unknown, verb: string, id?: string): string {
  const art = artifactOf(res);
  const aid = art?.id ?? id ?? "?";
  const ver = versionIdOf(res) ?? "?";
  return [`${verb} ${art?.title ? `"${art.title}" ` : ""}(${aid})`, `version: ${ver} (live)`, ...urlLines(res)].join("\n");
}

const verboseOption = { type: "boolean", desc: "Include the full file manifest (sha256, sizes) in --json output" } as const;

const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

/** `vitrine publish` for this target again, with the given flags kept (without --path a page would land on index.html). */
function publishCommand(target: string, id: string, v: ParsedValues, flags: string[]): string {
  const kept = flags.flatMap((f) => [str(v[f]) ?? strs(v[f])].flat().map((value) => ` --${f}=${shellQuote(value)}`));
  return `vitrine publish ${shellQuote(target)} --id ${id}${kept.join("")}`;
}

/** The given --base, or a usage error that names the live version and the command to retry (`retry` precedes --base). */
async function requireBase(ctx: Ctx, base: string | undefined, id: string, retry: string): Promise<string> {
  if (base) return base;
  const live = await liveVersion(ctx, id);
  throw new UsageError(
    `--base VERSION is required when updating an artifact; the live version is ${live}`,
    `If you've seen that version, retry: ${retry} --base ${live}   (to read it first: vitrine cat ${id})`,
  );
}

function readTextArg(ctx: Ctx, file: string): string {
  if (file === "-") return ctx.io.readStdin();
  try {
    return readFileSync(resolve(ctx.io.cwd, file), "utf8");
  } catch {
    throw new UsageError(`cannot read ${file}`);
  }
}

function fmtTable(rows: string[][]): string {
  if (rows.length === 0) return "";
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows
    .map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join("  "))
    .join("\n");
}

/** Normalise the many plausible shapes of a file listing into [{path, ...meta}]. */
export function fileEntries(res: unknown): { path: string; size?: number; content_type?: string }[] {
  const obj = (res && typeof res === "object" ? res : {}) as Record<string, unknown>;
  const files = Array.isArray(res) ? res : (obj.files ?? (obj.version as Record<string, unknown> | undefined)?.files);
  if (Array.isArray(files)) {
    return files
      .map((f) => (typeof f === "string" ? { path: f } : (f as { path: string })))
      .filter((f) => typeof f?.path === "string");
  }
  if (files && typeof files === "object") {
    return Object.entries(files as Record<string, object>).map(([path, meta]) => ({ path, ...meta }));
  }
  return [];
}

/** Safe destination for a server-supplied path inside `dir`. */
export function safeJoin(dir: string, rel: string): string {
  const root = resolve(dir);
  const dest = resolve(root, rel.replace(/^\/+/, ""));
  if (dest !== root && !dest.startsWith(root + sep)) throw new Error(`refusing to write outside ${dir}: ${rel}`);
  return dest;
}

export function parseEditsFile(text: string): { edits: TextEdit[]; path?: string; base_version?: string } {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`--edits is not valid JSON: ${(e as Error).message}`);
  }
  const obj = (Array.isArray(j) ? { edits: j } : j) as Record<string, unknown>;
  if (!obj || !Array.isArray(obj.edits)) {
    throw new UsageError('--edits must be a JSON array of {"old_text","new_text"} or {"edits":[...]}');
  }
  const edits = obj.edits.map((e, i) => {
    const r = (e ?? {}) as Record<string, unknown>;
    const old_text = r.old_text ?? r.old;
    const new_text = r.new_text ?? r.new;
    if (typeof old_text !== "string" || typeof new_text !== "string") {
      throw new UsageError(`--edits entry ${i} needs string "old_text" and "new_text"`);
    }
    return { old_text, new_text };
  });
  return {
    edits,
    path: typeof obj.path === "string" ? obj.path : undefined,
    base_version: typeof obj.base_version === "string" ? obj.base_version : undefined,
  };
}

function defaultTitle(target: string, coll: Collection): string {
  const index = coll.files.find((f) => f.path === "index.html" && f.encoding === "utf8");
  const fromHtml = index ? htmlTitle(index.content) : undefined;
  if (fromHtml) return fromHtml;
  const name = basename(resolve(target));
  return name.slice(0, name.length - extname(name).length) || name;
}

// ---------------------------------------------------------------- commands

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The name shown to the person approving; `--name` overrides it. */
const defaultAgentName = (ctx: Ctx) => `${ctx.io.env.CLAUDECODE ? "Claude Code" : "vitrine CLI"} on ${hostname().replace(/\.local$/, "")}`;

/** Asks the server for access and remembers the request, so `--finish` can run in another process. */
async function startLogin(ctx: Ctx, url: string, name: string): Promise<{ pending: PendingLogin; link: string; code: string }> {
  const r = await ctx.client({ auth: false }).requestAccess(name);
  const pending = { url, device_code: r.device_code, interval: r.interval, expires_at: new Date(Date.now() + r.expires_in * 1000).toISOString() };
  const { path } = ctx.cfg;
  writeConfig(path, { ...readConfig(path), pending });
  return { pending, link: r.verification_uri_complete, code: r.user_code };
}

/** Waits for the person's answer and saves the token. Undefined when they haven't answered within `seconds`. */
async function finishLogin(ctx: Ctx, pending: PendingLogin, seconds: number): Promise<AccessGranted | undefined> {
  const client = new VitrineClient({ url: pending.url, fetch: ctx.io.fetch, userAgent: `vitrine-cli/${ctx.version}` });
  const { path } = ctx.cfg;
  const stop = Date.now() + seconds * 1000;
  for (let interval = pending.interval; ; await sleep(interval * 1000)) {
    try {
      const granted = await client.collectAccess(pending.device_code);
      const { pending: _done, ...rest } = readConfig(path);
      writeConfig(path, { ...rest, url: pending.url, token: granted.access_token });
      return granted;
    } catch (err) {
      const code = err instanceof VitrineApiError ? err.code : "";
      if (code === "slow_down") interval += 5;
      else if (code !== "authorization_pending") throw err;
    }
    if (Date.now() + interval * 1000 > stop) return undefined;
  }
}

const login: CommandDef = {
  name: "login",
  summary: "Get access to a server: a person approves a link in their browser",
  usage: "vitrine login [--url <server>] [--start | --finish] [--name NAME] [--token TOKEN]",
  description:
    "Prints a link and a code. The person opens the link, checks the code and chooses Allow; the CLI then\n" +
    "saves its own token in ~/.config/vitrine/config.json (mode 0600). No one copies a token.\n" +
    "If your shell shows output only when a command ends, use --start (prints the link and returns) and\n" +
    "then --finish (waits up to 100 seconds; run it again if the person needs longer).\n" +
    "With --token (or VITRINE_TOKEN) it saves that token instead, after checking it (exit 4 if rejected).",
  options: {
    start: { type: "boolean", desc: "Print the link and return without waiting" },
    finish: { type: "boolean", desc: "Wait for the approval of the link --start printed" },
    name: { type: "string", value: "NAME", desc: "What the person sees asking (default: this program and computer)" },
    "no-verify": { type: "boolean", desc: "With --token: save without contacting the server" },
  },
  examples: ["vitrine login --url https://vitrine.example.com", "vitrine login --start --name 'Claude Code on my laptop'", "vitrine login --finish"],
  args: [0, 0],
  async run(ctx, _pos, v) {
    const { url: rawUrl, token, tokenGiven, path } = ctx.cfg;
    const url = rawUrl?.replace(/\/+$/, "");
    const saved = (at: string) => `Logged in to ${at}\nConfig: ${path}`;

    if (v.finish) {
      const { pending } = readConfig(path);
      if (!pending) throw new UsageError("no login is waiting", "Run `vitrine login --start` first.");
      const granted = await finishLogin(ctx, pending, 100);
      if (!granted) throw new AuthError("not approved yet. Ask the person to open the link, then run `vitrine login --finish` again");
      ctx.result({ ok: true, url: pending.url, config: path, principal: granted.principal }, () => saved(pending.url));
      return;
    }
    if (!url) throw new UsageError("login needs --url (or VITRINE_URL)");
    if (tokenGiven) {
      if (v["no-verify"] !== true) await ctx.client().listArtifacts({ limit: 1 });
      const { pending: _dropped, ...rest } = readConfig(path);
      writeConfig(path, { ...rest, url, token });
      ctx.result({ ok: true, url, config: path, verified: v["no-verify"] !== true }, () => saved(url));
      return;
    }
    const { pending, link, code } = await startLogin(ctx, url, str(v.name) ?? defaultAgentName(ctx));
    const ask = `Ask the person to open this link and choose Allow:\n  ${link}\nThe page should show the code ${code}.`;
    if (v.start) {
      ctx.result({ link, code, expires_at: pending.expires_at, next: "vitrine login --finish" }, () => `${ask}\nThen run: vitrine login --finish`);
      return;
    }
    ctx.io.stderr(`${ask}\nWaiting...\n`);
    const granted = await finishLogin(ctx, pending, (Date.parse(pending.expires_at) - Date.now()) / 1000);
    if (!granted) throw new AuthError("the link expired before anyone approved it. Run `vitrine login` again");
    ctx.result({ ok: true, url, config: path, principal: granted.principal }, () => saved(url));
  },
};

const publish: CommandDef = {
  name: "publish",
  summary: "Create an artifact, or publish a new version of one",
  usage: "vitrine publish <dir|file> [--id ID --base VERSION] [--title T] [--icon WORD] [--label L] [--mode patch|replace]",
  description:
    "Without --id: creates a new artifact (private by default) from a directory or a single HTML file.\n" +
    "  A directory uploads every file (recursively; dotfiles and node_modules are skipped) and must contain\n" +
    "  index.html. A single .html file is uploaded as index.html. Binary files are sent base64.\n" +
    "  A HoloRune world (`holo export`) needs no page: it opens in the server's player.\n" +
    "  Title defaults to the HTML <title>, else the file/directory name.\n" +
    "With --id: publishes a new version. --base must be the current live version (see `vitrine get ID`);\n" +
    "  if someone published since, the server answers 409 and the CLI prints the live version and exits 3:\n" +
    "  re-read the artifact, reapply your change, retry with the new --base.\n" +
    "  --mode replace (default for directories) makes the upload the complete file set;\n" +
    "  --mode patch (default for a single file) adds/overwrites only the uploaded files, keeping the rest.\n" +
    "Limits: 32 MiB per file, 64 MiB per version, 256 files.",
  options: {
    id: { type: "string", value: "ID", desc: "Existing artifact id to publish a new version of" },
    base: { type: "string", value: "VERSION", desc: "Live version you are building on (required with --id)" },
    title: { type: "string", value: "TITLE", desc: "Artifact title" },
    icon: { type: "string", value: "WORD", desc: "One-word icon (e.g. chart, map, game)" },
    label: { type: "string", value: "LABEL", desc: "Short label for this version" },
    mode: { type: "string", value: "MODE", desc: "patch | replace (only with --id)" },
    path: { type: "string", value: "PATH", desc: "Single-file publish: path inside the artifact (default index.html for .html)" },
    remove: { type: "string", multiple: true, value: "PATH", desc: "Delete this path in the new version (with --id)" },
    verbose: verboseOption,
  },
  examples: [
    "vitrine publish ./report.html --title 'Q3 report'",
    "vitrine publish ./site/",
    "vitrine publish ./world.json --title 'Bubble sort'",
    "vitrine publish ./site/ --id 3f2c... --base v_01J... --label 'fix chart colors'",
    "vitrine publish ./logo.svg --id 3f2c... --base v_01J... --path img/logo.svg",
  ],
  args: [1, 1],
  async run(ctx, [target], v) {
    const coll = collect(resolve(ctx.io.cwd, target!), { path: str(v.path) });
    const [only] = coll.files;
    const isWorld = coll.files.length === 1 && only!.encoding === "utf8" && isHoloruneWorld(only!.content);
    const hasIndex = isWorld || coll.files.some((f) => f.path === "index.html");
    const id = str(v.id);
    const client = ctx.client();
    if (!id) {
      for (const flag of ["base", "mode", "remove"]) {
        if (v[flag] !== undefined) throw new UsageError(`--${flag} only applies with --id (updating an existing artifact)`);
      }
      if (!hasIndex) {
        throw new UsageError(
          "a new artifact needs index.html",
          coll.kind === "dir" ? "Add index.html to the directory." : "Publish an .html file, or pass --path index.html.",
        );
      }
      const res = await client.createArtifact(
        {
          title: str(v.title) ?? defaultTitle(target!, coll),
          icon: str(v.icon),
          label: str(v.label),
          files: coll.files.map(({ path, content, encoding }) => ({ path, content, encoding })),
        },
        { verbose: v.verbose === true },
      );
      const art = artifactOf(res);
      ctx.result(res, () =>
        [
          publishedSummary(res, "Created"),
          `files:   ${coll.files.length} (${coll.totalBytes} bytes)`,
          `Next update: ${publishCommand(target!, art?.id ?? "<id>", v, ["path"])} --base ${versionIdOf(res) ?? "<version>"}`,
        ].join("\n"),
      );
      return;
    }
    ctx.artifactId = id;
    const again = publishCommand(target!, id, v, ["path", "mode", "remove", "title", "icon", "label"]);
    const base = await requireBase(ctx, str(v.base), id, again);
    ctx.baseVersion = base;
    ctx.conflictHint = `Re-read the artifact (vitrine pull ${id} <dir> or vitrine cat ${id}), reapply your change, then retry: ${again} --base <live_version>`;
    const mode = (str(v.mode) ?? (coll.kind === "dir" ? "replace" : "patch")) as PublishMode;
    if (mode !== "patch" && mode !== "replace") throw new UsageError("--mode must be patch or replace");
    if (mode === "replace" && !hasIndex) throw new UsageError("--mode replace needs index.html in the upload");
    const remove = strs(v.remove);
    const res: unknown = await client.publishVersion(
      id,
      {
        base_version: base,
        mode,
        files: coll.files.map(({ path, content, encoding }) => ({ path, content, encoding })),
        ...(remove.length ? { remove } : {}),
        ...(str(v.title) ? { title: str(v.title) } : {}),
        ...(str(v.label) ? { label: str(v.label) } : {}),
      },
      { verbose: v.verbose === true },
    );
    const icon = str(v.icon);
    const newVersion = versionIdOf(res);
    if (icon && newVersion) {
      await client.patchArtifact(id, { icon, base_version: newVersion });
    }
    ctx.result(res, () =>
      [
        publishedSummary(res, "Published", id),
        `mode:    ${mode}, ${coll.files.length} file(s) uploaded${remove.length ? `, ${remove.length} removed` : ""}`,
        `Next update: ${publishCommand(target!, id, v, ["path", "mode"])} --base ${newVersion ?? "<version>"}`,
      ].join("\n"),
    );
  },
};

const edit: CommandDef = {
  name: "edit",
  summary: "Apply exact find/replace edits to a file as a new version",
  usage: "vitrine edit <id> --base VERSION (--old TEXT --new TEXT)... | --edits edits.json [--path index.html]",
  description:
    "Each old text must occur exactly once in the file when applied (edits apply in order); otherwise the\n" +
    "server rejects the whole request (422, exit 1) naming the failing edit and nothing is published.\n" +
    "--old/--new may be repeated; they pair up in order. For multi-line or quote-heavy text use --edits with\n" +
    "a JSON file (or - for stdin): [{\"old_text\": \"...\", \"new_text\": \"...\"}] or\n" +
    "{\"path\": \"index.html\", \"base_version\": \"v_...\", \"edits\": [...]}.\n" +
    "Exits 3 with the live version on conflict.",
  options: {
    base: { type: "string", value: "VERSION", desc: "Live version you are editing (required unless in the edits file)" },
    old: { type: "string", multiple: true, value: "TEXT", desc: "Exact text to replace (repeatable)" },
    new: { type: "string", multiple: true, value: "TEXT", desc: "Replacement text (repeatable, pairs with --old)" },
    edits: { type: "string", value: "FILE", desc: "JSON edits file, or - for stdin" },
    path: { type: "string", value: "PATH", desc: "File to edit (default index.html)" },
    label: { type: "string", value: "LABEL", desc: "Short label for the new version" },
    verbose: verboseOption,
  },
  examples: [
    "vitrine edit 3f2c... --base v_01J... --old '<h1>Draft</h1>' --new '<h1>Final</h1>'",
    "vitrine edit 3f2c... --base v_01J... --edits edits.json",
    "echo '[{\"old_text\":\"a\",\"new_text\":\"b\"}]' | vitrine edit 3f2c... --base v_01J... --edits -",
  ],
  args: [1, 1],
  async run(ctx, [id], v) {
    ctx.artifactId = id;
    const olds = strs(v.old);
    const news = strs(v.new);
    const editsFile = str(v.edits);
    let edits: TextEdit[];
    let path = str(v.path);
    let base = str(v.base);
    if (editsFile) {
      if (olds.length || news.length) throw new UsageError("use either --edits or --old/--new, not both");
      const parsed = parseEditsFile(readTextArg(ctx, editsFile));
      edits = parsed.edits;
      path ??= parsed.path;
      base ??= parsed.base_version;
    } else {
      if (olds.length !== news.length) {
        throw new UsageError(`--old given ${olds.length} time(s) but --new ${news.length} time(s); they must pair up`);
      }
      edits = olds.map((old_text, i) => ({ old_text, new_text: news[i]! }));
    }
    if (edits.length === 0) throw new UsageError("no edits given (use --old/--new or --edits)");
    base = await requireBase(ctx, base, id!, `vitrine edit ${id} ...`);
    ctx.baseVersion = base;
    ctx.conflictHint = `Re-read the file (vitrine cat ${id}${path ? ` ${path}` : ""}), check your old text still matches, retry with --base <live_version>`;
    const res = await ctx.client().edit(
      id!,
      {
        base_version: base,
        ...(path ? { path } : {}),
        ...(str(v.label) ? { label: str(v.label) } : {}),
        edits,
      },
      { verbose: v.verbose === true },
    );
    ctx.result(res, () =>
      [
        publishedSummary(res, `Applied ${edits.length} edit(s) to`, id),
        `Next edit: vitrine edit ${id} --base ${versionIdOf(res) ?? "<version>"} ...`,
      ].join("\n"),
    );
  },
};

const ls: CommandDef = {
  name: "ls",
  summary: "List your artifacts (or public ones)",
  usage: "vitrine ls [--query Q] [--limit N] [--cursor C] [--public]",
  options: {
    query: { type: "string", short: "q", value: "Q", desc: "Filter by title text" },
    limit: { type: "string", value: "N", desc: "Max results" },
    cursor: { type: "string", value: "C", desc: "Pagination cursor from a previous page" },
    public: { type: "boolean", desc: "List public artifacts (scope=public)" },
  },
  args: [0, 0],
  async run(ctx, _pos, v) {
    const limit = str(v.limit);
    if (limit !== undefined && !/^\d+$/.test(limit)) throw new UsageError("--limit must be a positive integer");
    const res = await ctx.client().listArtifacts({
      query: str(v.query),
      cursor: str(v.cursor),
      limit: limit ? Number(limit) : undefined,
      scope: v.public ? "public" : undefined,
    });
    const items = listOf<Artifact>(res, "artifacts");
    ctx.result(res, () => {
      if (items.length === 0) return "No artifacts.";
      const rows = [["ID", "VISIBILITY", "LIVE", "UPDATED", "TITLE"]];
      for (const a of items) {
        rows.push([a.id, a.visibility ?? "", a.live_version ?? "", a.updated_at ?? "", a.title ?? ""]);
      }
      const cur = nextCursor(res);
      return fmtTable(rows) + (cur ? `\nMore: vitrine ls --cursor ${cur}` : "");
    });
  },
};

const get: CommandDef = {
  name: "get",
  summary: "Show artifact metadata (live version, visibility, URLs)",
  usage: "vitrine get <id>",
  options: {},
  args: [1, 1],
  async run(ctx, [id], _v) {
    const res = await ctx.client().getArtifact(id!);
    const a = artifactOf(res) ?? (res as Artifact);
    ctx.result(res, () =>
      [
        `id:           ${a.id}`,
        `title:        ${a.title ?? ""}`,
        a.icon ? `icon:         ${a.icon}` : undefined,
        `visibility:   ${a.visibility ?? ""}`,
        `live_version: ${a.live_version ?? ""}`,
        a.owner ? `owner:        ${a.owner}` : undefined,
        a.created_at ? `created_at:   ${a.created_at}` : undefined,
        a.updated_at ? `updated_at:   ${a.updated_at}` : undefined,
        ...urlLines(res, 14),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  },
};

const cat: CommandDef = {
  name: "cat",
  summary: "Print one file of an artifact to stdout",
  usage: "vitrine cat <id> [path] [--version VERSION]",
  description: "path defaults to index.html; version defaults to live. Output is the raw bytes.",
  options: { version: { type: "string", value: "VERSION", desc: "Version to read (default: live)" } },
  args: [1, 2],
  async run(ctx, [id, path = "index.html"], v) {
    const version = str(v.version);
    const bytes = await ctx.client().getFile(id!, path, version);
    if (!ctx.json) {
      ctx.io.stdout(bytes);
      return;
    }
    let content: string;
    let encoding: "utf8" | "base64" = "utf8";
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      content = Buffer.from(bytes).toString("base64");
      encoding = "base64";
    }
    ctx.out(JSON.stringify({ id, path, version: version ?? "live", encoding, content }, null, 2));
  },
};

const pull: CommandDef = {
  name: "pull",
  summary: "Download every file of an artifact version into a directory",
  usage: "vitrine pull <id> <dir> [--version VERSION]",
  description:
    "Writes all files of the version (default: live) under <dir> and prints the version pulled.\n" +
    "Edit locally, then: vitrine publish <dir> --id <id> --base <that version>",
  options: { version: { type: "string", value: "VERSION", desc: "Version to pull (default: live)" } },
  args: [2, 2],
  async run(ctx, [id, dir], v) {
    const client = ctx.client();
    const version = str(v.version) ?? (await liveVersion(ctx, id!));
    const entries = fileEntries(await client.listFiles(id!, version));
    const root = resolve(ctx.io.cwd, dir!);
    const written: string[] = [];
    for (const f of entries) {
      const dest = safeJoin(root, f.path);
      const bytes = await client.getFile(id!, f.path, version);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
      written.push(f.path);
    }
    ctx.result({ id, version, dir: root, files: written }, () =>
      [
        `Pulled ${written.length} file(s) of ${id} @ ${version} into ${root}`,
        ...written.map((p) => `  ${p}`),
        `Publish changes: vitrine publish ${dir} --id ${id} --base ${version}`,
      ].join("\n"),
    );
  },
};

const share: CommandDef = {
  name: "share",
  summary: "Set visibility: private | unlisted | public",
  usage: "vitrine share <id> private|unlisted|public [--base VERSION]",
  description:
    "private: only you. unlisted: anyone with the link. public: anyone, and listed in /explore.\n" +
    "--base is optional (advisory): when omitted the CLI fetches the live version and says so on stderr.",
  options: { base: { type: "string", value: "VERSION", desc: "Expected live version (default: fetched)" } },
  args: [2, 2],
  async run(ctx, [id, vis], v) {
    if (!VISIBILITIES.includes(vis as Visibility)) {
      throw new UsageError(`visibility must be one of: ${VISIBILITIES.join(", ")}`);
    }
    ctx.artifactId = id;
    const base = await advisoryBase(ctx, v, id!);
    ctx.baseVersion = base;
    const res = await ctx.client().patchArtifact(id!, { visibility: vis as Visibility, base_version: base });
    ctx.result(res, () => [`${id} is now ${vis}`, ...urlLines(res)].join("\n"));
  },
};

const versions: CommandDef = {
  name: "versions",
  summary: "List the version history of an artifact",
  usage: "vitrine versions <id>",
  options: {},
  args: [1, 1],
  async run(ctx, [id], _v) {
    const client = ctx.client();
    const [res, art] = await Promise.all([client.listVersions(id!), client.getArtifact(id!).catch(() => undefined)]);
    const live = artifactOf(art)?.live_version;
    const items = listOf<Version>(res, "versions");
    ctx.result(res, () => {
      if (items.length === 0) return "No versions.";
      const rows = [["", "VERSION", "CREATED", "PARENT", "LABEL"]];
      for (const x of items) {
        rows.push([x.id === live ? "*" : "", x.id, x.created_at ?? "", x.parent_version ?? "", x.label ?? ""]);
      }
      return fmtTable(rows) + (live ? "\n(* = live)" : "");
    });
  },
};

const rollback: CommandDef = {
  name: "rollback",
  summary: "Make an earlier version live again",
  usage: "vitrine rollback <id> <version> [--base VERSION]",
  description:
    "--base is optional (advisory): when omitted the CLI fetches the live version and says so on stderr.\n" +
    "Exits 3 if the live version changed meanwhile.",
  options: {
    base: { type: "string", value: "VERSION", desc: "Expected live version (default: fetched)" },
    verbose: verboseOption,
  },
  args: [2, 2],
  async run(ctx, [id, version], v) {
    ctx.artifactId = id;
    const base = await advisoryBase(ctx, v, id!);
    ctx.baseVersion = base;
    const res = await ctx.client().rollback(id!, { version: version!, base_version: base }, { verbose: v.verbose === true });
    ctx.result(res, () => publishedSummary(res, `Rolled back to ${version}:`, id));
  },
};

const rm: CommandDef = {
  name: "rm",
  summary: "Delete an artifact (soft delete)",
  usage: "vitrine rm <id>",
  options: {},
  args: [1, 1],
  async run(ctx, [id], _v) {
    const res = await ctx.client().deleteArtifact(id!);
    ctx.result(res ?? { ok: true, id, deleted: true }, () => `Deleted ${id}`);
  },
};

const guide: CommandDef = {
  name: "guide",
  summary: "Print the short agent guide, or one topic (storage, editing, ...; 'all' for everything)",
  usage: "vitrine guide [topic]",
  description: "Not needed for a plain publish. Same text as the MCP `guide` tool and GET /api/v1/guide.",
  options: {},
  args: [0, 1],
  async run(ctx, [topic], _v) {
    const text = await ctx.client({ auth: false }).guide(topic);
    ctx.result({ topic: topic ?? null, content: text }, () => text);
  },
};

const token: CommandDef = {
  name: "token",
  summary: "Manage API tokens (admin): token create <name>",
  usage: "vitrine token create <name>",
  description: "Creates an API token for a new principal/agent. The secret is shown once; store it.",
  options: {},
  args: [2, 2],
  async run(ctx, [sub, name], _v) {
    if (sub !== "create") throw new UsageError(`unknown token subcommand: ${sub}`, "Usage: vitrine token create <name>");
    const res = await ctx.client().createToken(name!);
    const secret = (res?.token ?? res?.secret) as string | undefined;
    ctx.result(res, () =>
      [`Created token "${name}"${res?.id ? ` (${res.id})` : ""}`, `token: ${secret ?? JSON.stringify(res)}`, "Shown once. Use: vitrine login --url <server> --token <token>"].join("\n"),
    );
  },
};

const kv: CommandDef = {
  name: "kv",
  summary: "Artifact storage: kv ls|get|set|incr|rm [--scope shared|user]",
  usage:
    "vitrine kv ls <id> [--prefix P] | kv get <id> <key> | kv set <id> <key> <value> | kv incr <id> <key> [delta] | kv rm <id> <key>",
  description:
    "The same store pages reach via window.vitrine.storage. --scope shared (default) is one namespace per\n" +
    "artifact; --scope user is your own namespace. Values are JSON (≤64 KiB); `kv set` parses <value> as\n" +
    "JSON and falls back to a plain string (use --string to force a string, or --file FILE / --file - to read\n" +
    "the value). `kv incr` atomically adds delta (default 1; a missing key starts at 0) and prints the new value.",
  options: {
    scope: { type: "string", value: "SCOPE", desc: "shared (default) or user" },
    prefix: { type: "string", value: "P", desc: "kv ls: only keys with this prefix" },
    string: { type: "boolean", desc: "kv set: store the value as a string, never parse JSON" },
    file: { type: "string", value: "FILE", desc: "kv set: read the value from a file (- for stdin)" },
  },
  examples: [
    "vitrine kv set 3f2c... high_score 42",
    "vitrine kv get 3f2c... high_score",
    "vitrine kv incr 3f2c... votes/option-a",
    "vitrine kv ls 3f2c... --prefix votes/",
    "vitrine kv set 3f2c... draft '{\"x\":1}' --scope user",
  ],
  args: [2, 4],
  async run(ctx, [sub, id, key, value], v) {
    const scopeArg = str(v.scope);
    if (scopeArg !== undefined && !STORAGE_SCOPES.includes(scopeArg as StorageScope)) {
      throw new UsageError(`--scope must be one of: ${STORAGE_SCOPES.join(", ")}`);
    }
    const opts = { scope: scopeArg as StorageScope | undefined };
    const client = ctx.client();
    const count = [id, key, value].filter((x) => x !== undefined).length;
    const need = (min: number, max = min) => {
      if (count < min || count > max) throw new UsageError(`kv ${sub}: wrong number of arguments`, `Usage: ${kv.usage}`);
    };
    switch (sub) {
      case "ls": {
        need(1);
        const res = await client.kvList(id!, str(v.prefix), opts);
        const items = listOf<{ key: string; updated_at?: string } | string>(res, "keys");
        ctx.result(res, () =>
          items.length ? items.map((k) => (typeof k === "string" ? k : k.key)).join("\n") : "No keys.",
        );
        return;
      }
      case "get": {
        need(2);
        const res = await client.kvGet(id!, key!, opts);
        const val = res && typeof res === "object" && "value" in res ? (res as { value: unknown }).value : res;
        ctx.result(res, () => (typeof val === "string" ? val : JSON.stringify(val, null, 2)));
        return;
      }
      case "set": {
        const file = str(v.file);
        need(file ? 2 : 3);
        const rawValue = file ? readTextArg(ctx, file) : value!;
        let parsed: unknown = rawValue;
        if (v.string !== true) {
          try {
            parsed = JSON.parse(rawValue);
          } catch {
            parsed = rawValue;
          }
        }
        const res = await client.kvSet(id!, key!, parsed, opts);
        ctx.result(res ?? { ok: true, key, value: parsed }, () => `Set ${key}`);
        return;
      }
      case "incr": {
        need(2, 3);
        const delta = value === undefined ? 1 : Number(value);
        if (!Number.isFinite(delta)) throw new UsageError("kv incr: delta must be a number");
        const res = await client.kvIncr(id!, key!, delta, opts);
        ctx.result(res, () => String(res.value));
        return;
      }
      case "rm": {
        need(2);
        const res = await client.kvDelete(id!, key!, opts);
        ctx.result(res ?? { ok: true, key, deleted: true }, () => `Deleted ${key}`);
        return;
      }
      default:
        throw new UsageError(`unknown kv subcommand: ${sub}`, `Usage: ${kv.usage}`);
    }
  },
};

export const COMMANDS: CommandDef[] = [
  login, publish, edit, ls, get, cat, pull, share, versions, rollback, rm, guide, token, kv,
];

export function findCommand(name: string): CommandDef | undefined {
  return COMMANDS.find((c) => c.name === name);
}
