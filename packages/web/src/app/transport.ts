// Data layer for the app: either the real vitrine HTTP API (same origin) or a fully in-browser
// demo store when the site is deployed as static files (no /api/v1 health response).

export type Visibility = "private" | "unlisted" | "public";

export interface ArtifactUrls {
  viewer: string;
  live: string;
  version?: string;
  preview?: string;
  api?: string;
}

export interface Artifact {
  id: string;
  title: string;
  icon: string;
  owner: string;
  visibility: Visibility;
  live_version: string;
  created_at: string;
  updated_at: string;
  urls: ArtifactUrls;
}

export interface WhoAmI {
  principal: string;
  via: string;
  admin: boolean;
}

export interface VersionInfo {
  id: string;
  label: string | null;
  created_at: string;
}

export interface ViewerData {
  artifact: Omit<Artifact, "urls">;
  version: VersionInfo;
  versions: VersionInfo[];
  src: string;
  sandbox: string;
  viewer: { id: string | null; isOwner: boolean; canWrite: boolean };
  vn: string;
  urls: { viewer: string; raw: string };
}

export interface PublishInput {
  title: string;
  icon: string;
  visibility: Visibility;
  label?: string;
  html: string;
}

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 0,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface Transport {
  mode: "live" | "demo";
  /** Whether this surface accepts writes (publishing, visibility changes). Read-only demo mode is false. */
  writable: boolean;
  whoami(): Promise<WhoAmI | null>;
  list(scope: "mine" | "public"): Promise<Artifact[]>;
  viewer(id: string, version?: string): Promise<ViewerData>;
  publish(input: PublishInput): Promise<{ id: string }>;
  patch(id: string, patch: { visibility?: Visibility; title?: string }): Promise<void>;
  logout(): void;
}

// ---- shared constants ----

/** Must match SANDBOX in packages/server/src/content.ts. */
export const SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";

export const ICONS = ["page", "chart", "notes", "photo", "play", "flag", "box", "flask", "spark"];

export const VISIBILITIES: { value: Visibility; hint: string }[] = [
  { value: "private", hint: "Only you. Links need a short-lived signed preview." },
  { value: "unlisted", hint: "Anyone with the link, not listed in Explore." },
  { value: "public", hint: "Anyone, and listed in Explore." },
];

export function catNo(id: string): string {
  return `Nº ${id.slice(0, 4).toUpperCase()}`;
}

export function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  const units: [number, string][] = [
    [60, "min"],
    [3600, "hr"],
    [86400, "day"],
    [2592000, "mo"],
    [31536000, "yr"],
  ];
  let [div, name] = units[0]!;
  for (const u of units) if (s >= u[0]) [div, name] = u;
  const n = Math.floor(s / div);
  return `${n} ${name}${n === 1 || name === "min" || name === "hr" ? "" : "s"} ago`;
}

export function previewSrc(a: Artifact): string {
  return a.urls.preview ?? a.urls.live;
}

// ---- live transport ----

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/v1${path}`, init);
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-JSON error page
  }
  if (!res.ok) {
    throw new ApiError(
      typeof body.error === "string" ? body.error : `http_${res.status}`,
      typeof body.message === "string" ? body.message : `Request failed (${res.status})`,
      res.status,
    );
  }
  return body as T;
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export function liveTransport(): Transport {
  return {
    mode: "live",
    writable: true,
    async whoami() {
      const res = await fetch("/api/v1/whoami");
      if (res.status === 401) return null;
      if (!res.ok) return null;
      return (await res.json()) as WhoAmI;
    },
    async list(scope) {
      const data = await api<{ artifacts: Artifact[] }>(`/artifacts?scope=${scope}&limit=200`);
      return data.artifacts;
    },
    viewer(id, version) {
      const q = version ? `?version=${encodeURIComponent(version)}` : "";
      return api<ViewerData>(`/artifacts/${encodeURIComponent(id)}/viewer${q}`);
    },
    async publish(input) {
      const files = [{ path: "index.html", content: input.html }];
      const data = await api<{ artifact: Artifact }>(
        "/artifacts",
        jsonInit("POST", {
          title: input.title,
          icon: input.icon,
          visibility: input.visibility,
          ...(input.label ? { label: input.label } : {}),
          files,
        }),
      );
      return { id: data.artifact.id };
    },
    async patch(id, patch) {
      await api(`/artifacts/${encodeURIComponent(id)}`, jsonInit("PATCH", patch));
    },
    logout() {
      const form = document.createElement("form");
      form.method = "post";
      form.action = "/logout";
      form.hidden = true;
      document.body.append(form);
      form.submit();
    },
  };
}

// ---- demo transport (static deploy: no server, everything in this browser) ----

interface DemoVersion extends VersionInfo {
  /** Inline HTML for browser-published artifacts. Seeds omit this and use `src`. */
  html?: string;
}

interface DemoRecord {
  id: string;
  title: string;
  icon: string;
  owner: string;
  visibility: Visibility;
  live_version: string;
  created_at: string;
  updated_at: string;
  versions: DemoVersion[];
  /** Static seed path (without query). */
  src?: string;
}

const DEMO_STORE_KEY = "vitrine.demo.v1";
const DEMO_OWNER = "you@demo";

function base32(n: number): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let out = "";
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

function versionId(): string {
  return `v_${base32(26)}`;
}

function seedRecords(): DemoRecord[] {
  const now = Date.now();
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const seed = (id: string, title: string, icon: string, visibility: Visibility, src: string, msAgo: number): DemoRecord => {
    const vid = versionId();
    const created = iso(msAgo);
    return {
      id,
      title,
      icon,
      owner: DEMO_OWNER,
      visibility,
      live_version: vid,
      created_at: created,
      updated_at: created,
      src,
      versions: [{ id: vid, label: "first", created_at: created }],
    };
  };
  return [
    seed("c0de1a02-7f3b-4c58-9e21-5d8b6a4f0c93", "Vitrine, in vitrine", "box", "public", "/demo/a/vitrine-in-vitrine/index.html", 35 * 60_000),
    seed("4a7f9c21-3e5b-4d8a-9f1c-2b6d8e0a1c44", "Tide Chart", "chart", "public", "/demo/a/tide-chart/index.html", 2 * 3600_000),
    seed("9d3c5e07-8b1a-4f62-a0d3-6c2e4f8b9a17", "Field Notes", "notes", "public", "/demo/a/field-notes/index.html", 26 * 3600_000),
    seed("b8e2a6d4-1c9f-4b73-8e5a-0d7c3f9b2e68", "Palindrome", "page", "unlisted", "/demo/a/palindrome/index.html", 3 * 86400_000),
  ];
}

function loadDemo(): DemoRecord[] {
  try {
    const raw = localStorage.getItem(DEMO_STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { artifacts?: DemoRecord[] };
      if (parsed && Array.isArray(parsed.artifacts) && parsed.artifacts.length) return parsed.artifacts;
    }
  } catch {
    // corrupted or unavailable storage: fall back to fresh seeds
  }
  const seeded = seedRecords();
  saveDemo(seeded);
  return seeded;
}

function saveDemo(artifacts: DemoRecord[]): void {
  try {
    localStorage.setItem(DEMO_STORE_KEY, JSON.stringify({ artifacts }));
  } catch {
    // private mode or quota: keep going in memory for this page view
  }
}

/**
 * Browser-only demo transport. Publishing is off unless the static host explicitly flags it on
 * (`publish: true` in the demo health response); when enabled, writes stay in this browser's
 * localStorage. The default is read-only so a public demo has no server-like write surface.
 */
export function demoTransport(options: { writable?: boolean } = {}): Transport {
  const writable = options.writable === true;
  let records = loadDemo();
  const blobUrls = new Map<string, string>();

  const readOnly = () =>
    new ApiError("read_only", "This demo is read-only; publish on a live vitrine server.", 403);

  const srcFor = (record: DemoRecord, version: DemoVersion): string => {
    if (!version.html) return record.src ?? "/demo/a/tide-chart/index.html";
    const key = `${record.id}:${version.id}`;
    let url = blobUrls.get(key);
    if (!url) {
      url = URL.createObjectURL(new Blob([version.html], { type: "text/html;charset=utf-8" }));
      blobUrls.set(key, url);
    }
    return url;
  };

  const toArtifact = (r: DemoRecord): Artifact => {
    const live = r.versions.find((v) => v.id === r.live_version) ?? r.versions[0]!;
    const liveSrc = srcFor(r, live);
    const viewerUrl = `${location.origin}/app/v/${r.id}`;
    return {
      id: r.id,
      title: r.title,
      icon: r.icon,
      owner: r.owner,
      visibility: r.visibility,
      live_version: r.live_version,
      created_at: r.created_at,
      updated_at: r.updated_at,
      urls: { viewer: viewerUrl, live: liveSrc, version: liveSrc },
    };
  };

  return {
    mode: "demo",
    writable,
    async whoami() {
      return { principal: DEMO_OWNER, via: "demo", admin: false };
    },
    async list(scope) {
      return records
        .filter((r) => scope === "public" ? r.visibility === "public" : true)
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
        .map(toArtifact);
    },
    async viewer(id, version) {
      const record = records.find((r) => r.id === id);
      if (!record) throw new ApiError("not_found", "No such artifact in this collection.", 404);
      const vid = version || record.live_version;
      const v = record.versions.find((x) => x.id === vid);
      if (!v) throw new ApiError("not_found", "That version does not belong to this artifact.", 404);
      const src = srcFor(record, v);
      return {
        artifact: {
          id: record.id,
          title: record.title,
          icon: record.icon,
          owner: record.owner,
          visibility: record.visibility,
          live_version: record.live_version,
          created_at: record.created_at,
          updated_at: record.updated_at,
        },
        version: { id: v.id, label: v.label, created_at: v.created_at },
        versions: record.versions.map((x) => ({ id: x.id, label: x.label, created_at: x.created_at })),
        src,
        sandbox: SANDBOX,
        // Demo pages are static files / blob URLs without the server-injected bridge shim.
        viewer: { id: null, isOwner: writable, canWrite: writable },
        vn: "",
        urls: { viewer: `${location.origin}/app/v/${record.id}`, raw: src },
      };
    },
    async publish(input) {
      if (!writable) throw readOnly();
      const id = crypto.randomUUID();
      const vid = versionId();
      const now = new Date().toISOString();
      records = [
        ...records,
        {
          id,
          title: input.title,
          icon: input.icon,
          owner: DEMO_OWNER,
          visibility: input.visibility,
          live_version: vid,
          created_at: now,
          updated_at: now,
          versions: [{ id: vid, label: input.label || null, created_at: now, html: input.html }],
        },
      ];
      saveDemo(records);
      return { id };
    },
    async patch(id, patch) {
      if (!writable) throw readOnly();
      const record = records.find((r) => r.id === id);
      if (!record) throw new ApiError("not_found", "No such artifact in this collection.", 404);
      if (patch.visibility) record.visibility = patch.visibility;
      if (patch.title) record.title = patch.title;
      record.updated_at = new Date().toISOString();
      records = [...records];
      saveDemo(records);
    },
    logout() {
      // Demo has no session to end.
    },
  };
}

/** Probes for a real API; returns a live transport when present, otherwise the in-browser demo. */
export async function createTransport(): Promise<Transport> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch("/api/v1/health", { headers: { accept: "application/json" }, signal: controller.signal });
    clearTimeout(timer);
    if (res.ok && (res.headers.get("content-type") ?? "").includes("application/json")) {
      const body = (await res.json()) as { ok?: boolean; publish?: boolean };
      if (body && body.ok === true) return liveTransport();
      // Static demo health advertises the DEMO_PUBLISH flag; anything but an explicit true is read-only.
      return demoTransport({ writable: body?.publish === true });
    }
  } catch {
    // static host / offline: demo mode
  }
  return demoTransport();
}
