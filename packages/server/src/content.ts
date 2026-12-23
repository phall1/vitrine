// Artifact content serving at /a/<id>/<version|live>/<path>, with isolation headers.
import type { Context } from "hono";
import { getSigningKey } from "./db";
import type { AppEnv, Env } from "./env";
import { playerFile } from "./holorune";
import { type ArtifactRow, getArtifact, getVersion } from "./store";
import { b64urlEncode, safeEqual } from "./util";

export const SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";
export const CONTENT_CSP = `sandbox ${SANDBOX}`;

export function appOrigin(c: Context<AppEnv>): string {
  return c.env.APP_ORIGIN ? new URL(c.env.APP_ORIGIN).origin : new URL(c.req.url).origin;
}

export function contentOrigin(c: Context<AppEnv>): string {
  return c.env.CONTENT_ORIGIN ? new URL(c.env.CONTENT_ORIGIN).origin : appOrigin(c);
}

/** True when this request arrived on the dedicated content host. */
export function isContentHost(c: Context<AppEnv>): boolean {
  if (!c.env.CONTENT_ORIGIN) return false;
  return new URL(c.req.url).host === new URL(c.env.CONTENT_ORIGIN).host;
}

// ---- signed version segments: <version>~<exp>~<sig> ----
// Private artifacts are only reachable on the content origin through a short-lived signed
// segment minted for a viewer who is allowed to see them. The content origin never reads auth.

/** HMAC with the server's signing key. Callers prefix `msg` with its purpose so one use can't stand in for another. */
export async function mac(env: Env, msg: string): Promise<string> {
  const key = await getSigningKey(env);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return b64urlEncode(new Uint8Array(sig)).slice(0, 32);
}

export async function signSegment(env: Env, id: string, version: string, ttlSeconds = 12 * 3600): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `${version}~${exp}~${await mac(env, `${id}/${version}/${exp}`)}`;
}

async function verifySegment(env: Env, id: string, seg: string): Promise<{ version: string; signed: boolean } | null> {
  const parts = seg.split("~");
  if (parts.length === 1) return { version: seg, signed: false };
  if (parts.length !== 3) return null;
  const [version, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return null;
  return safeEqual(sig, await mac(env, `${id}/${version}/${exp}`)) ? { version, signed: true } : null;
}

/** Public URLs for an artifact. `preview` is a signed URL that works even for private artifacts. */
export async function artifactUrls(c: Context<AppEnv>, a: ArtifactRow, opts: { sign?: boolean } = {}) {
  const app = appOrigin(c);
  const content = contentOrigin(c);
  const urls: Record<string, string> = {
    viewer: `${app}/v/${a.id}`,
    live: `${content}/a/${a.id}/live/`,
    api: `${app}/api/v1/artifacts/${a.id}`,
  };
  if (a.live_version) urls.version = `${content}/a/${a.id}/${a.live_version}/`;
  if (opts.sign && a.live_version && a.visibility === "private") {
    urls.preview = `${content}/a/${a.id}/${await signSegment(c.env, a.id, a.live_version)}/`;
  }
  return urls;
}

// ---- storage bridge shim, injected into served HTML documents ----
// The viewer loads the frame with ?vn=<nonce>, a value it minted for exactly that artifact and version:
// `<random>.<exp>.<hmac(vn/id/version/random/exp)>`, valid for a few minutes. The content server injects
// it only into a page of that artifact/version; the shim echoes it on every message and the viewer
// answers only the current one, rotating it when the frame navigates. A page reached by navigating
// inside the frame (or handed a nonce minted for another artifact) has none, so it never gets storage.

const NONCE_RE = /^([A-Za-z0-9_-]{16,64})\.(\d{1,12})\.([A-Za-z0-9_-]{32})$/;
export const BRIDGE_NONCE_TTL_SECONDS = 10 * 60;

/** A bridge nonce for one viewer load of `id`/`version`. */
export async function mintBridgeNonce(env: Env, id: string, version: string, ttlSeconds = BRIDGE_NONCE_TTL_SECONDS): Promise<string> {
  const rand = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  return `${rand}.${exp}.${await mac(env, `vn/${id}/${version}/${rand}/${exp}`)}`;
}

/** The `vn` query parameter, only if it is an unexpired nonce minted for this artifact and version. */
export async function bridgeNonce(env: Env, url: URL, id: string, version: string): Promise<string | null> {
  const m = NONCE_RE.exec(url.searchParams.get("vn") ?? "");
  if (!m) return null;
  const [vn, rand, expStr, sig] = m;
  if (Number(expStr) * 1000 < Date.now()) return null;
  return safeEqual(sig, await mac(env, `vn/${id}/${version}/${rand}/${expStr}`)) ? vn : null;
}

const SHIM_JS = `(()=>{if(window.vitrine)return;const N=__NONCE__,P=new Map,R=Math.random().toString(36).slice(2);let n=0;
const live=parent!==window&&!!N;
const E=(code,m)=>Object.assign(new Error(m),{code});
addEventListener("message",e=>{const d=e.data;if(!d||d.vitrine!==1||e.source!==parent||!P.has(d.id))return;const p=P.get(d.id);P.delete(d.id);clearTimeout(p.t);d.ok?p.res(d.result):p.rej(E(d.code||"error",d.error||"vitrine storage error"))});
const call=(op,a)=>new Promise((res,rej)=>{if(!live)return rej(E("unavailable","vitrine.storage works only on the page the vitrine viewer (/v/<id>) loaded; not when opened raw or after navigating inside the frame"));const id=R+":"+ ++n;const t=setTimeout(()=>{P.delete(id);rej(E("timeout","vitrine.storage timed out"))},15000);P.set(id,{res,rej,t});parent.postMessage({vitrine:1,nonce:N,id,op,...a},"*")});
const S=o=>o&&typeof o==="object"&&o.scope||undefined;
const V={id:null,isOwner:false,canWrite:false,available:false};
const v=window.vitrine={viewer:V,storage:{
get:(k,o)=>call("get",{key:k,scope:S(o)}),
set:(k,val,o)=>call("set",{key:k,value:val,scope:S(o)}),
delete:(k,o)=>call("delete",{key:k,scope:S(o)}),
list:(p,o)=>{if(p&&typeof p==="object"){o=p;p=""}return call("list",{prefix:p||"",scope:S(o)})},
incr:(k,d,o)=>{if(d&&typeof d==="object"){o=d;d=undefined}return call("incr",{key:k,delta:d===undefined?1:d,scope:S(o)})}}};
v.ready=live?call("hello",{}).then(r=>v.viewer=Object.assign({},r,{available:true}),()=>V):Promise.resolve(V);})();`;

/** The bridge `<script>`; `nonce` comes from the viewer's frame URL (null outside the viewer). */
export function bridgeShim(nonce: string | null = null): string {
  return `<script data-vitrine-bridge>${SHIM_JS.replace("__NONCE__", JSON.stringify(nonce)).replace(/\n/g, "")}</script>`;
}

/** Inserts the bridge shim right after <head>, else after the doctype/<html>, never before the doctype. */
export function injectBridge(html: string, nonce: string | null = null): string {
  const shim = bridgeShim(nonce);
  for (const re of [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html);
    if (m) {
      const at = m.index + m[0].length;
      return html.slice(0, at) + shim + html.slice(at);
    }
  }
  return shim + html;
}

export function contentHeaders(h: Headers): void {
  h.set("Content-Security-Policy", CONTENT_CSP);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  // Sandboxed documents have an opaque origin: their own fetch()/module scripts are cross-origin.
  h.set("Access-Control-Allow-Origin", "*");
  h.set("Cross-Origin-Resource-Policy", "cross-origin");
}

function plain(status: number, body: string): Response {
  const res = new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  contentHeaders(res.headers);
  return res;
}

export async function serveContent(c: Context<AppEnv>): Promise<Response> {
  const url = new URL(c.req.url);
  if (c.env.CONTENT_ORIGIN && !isContentHost(c)) {
    return c.redirect(new URL(url.pathname + url.search, c.env.CONTENT_ORIGIN).toString(), 302);
  }
  const parts = url.pathname.split("/"); // ["", "a", id, seg, ...rest]
  const [, , id, seg] = parts;
  if (id === "-" && seg === "holorune") return playerFile(c, parts.slice(4).join("/")) ?? plain(404, "not found");
  if (!id || !seg) return plain(404, "not found");
  if (parts.length === 4) return c.redirect(`${url.pathname}/${url.search}`, 301);
  let path: string;
  try {
    path = parts.slice(4).map(decodeURIComponent).join("/");
  } catch {
    return plain(400, "bad path");
  }
  if (path === "" || path.endsWith("/")) path += "index.html";
  if (path.split("/").some((s) => s === ".." || s === ".")) return plain(400, "bad path");

  const a = await getArtifact(c.env, id);
  const ref = a ? await verifySegment(c.env, id, seg) : null;
  if (!a || !ref || (a.visibility === "private" && !ref.signed)) return plain(404, "not found");
  const vid = ref.version === "live" ? a.live_version : ref.version;
  const v = vid ? await getVersion(c.env, a.id, vid) : null;
  const file = v?.files[path];
  if (!v || !file) return plain(404, "not found");

  const etag = `"${file.sha256}"`;
  const headers = new Headers({ "Content-Type": file.content_type });
  contentHeaders(headers);
  const isHtml = file.content_type.startsWith("text/html");
  const nonce = isHtml ? await bridgeNonce(c.env, url, a.id, v.id) : null;
  const cacheable = ref.version !== "live";
  if (nonce) {
    // Carries a per-load bridge nonce: never cache or revalidate this body.
    headers.set("Cache-Control", "no-store");
  } else {
    headers.set("ETag", etag);
    headers.set(
      "Cache-Control",
      !cacheable ? "no-cache" : ref.signed ? "private, max-age=3600" : "public, max-age=31536000, immutable",
    );
    if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
  }

  const obj = await c.env.BLOBS.get(`blobs/${file.sha256}`);
  if (!obj) return plain(500, "blob missing");
  if (isHtml) {
    return new Response(c.req.method === "HEAD" ? null : injectBridge(await obj.text(), nonce), { headers });
  }
  headers.set("Content-Length", String(file.size));
  return new Response(c.req.method === "HEAD" ? null : obj.body, { headers });
}
