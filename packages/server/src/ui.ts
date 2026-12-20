// Server-rendered viewer UI: / (collection), /explore, /v/<id>, /login.
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { SESSION_COOKIE, SESSION_PREFIX, assertSameOrigin, authMiddleware, principalForToken } from "./auth";
import { SANDBOX, appOrigin, contentOrigin, mintBridgeNonce, signSegment } from "./content";
import type { AppEnv } from "./env";
import { type ArtifactRow, canView, getArtifact, getVersion, isOwner } from "./store";
import { viewerInfo } from "./storage";
import { escapeHtml, nowIso, randomToken, sha256Hex, ulid } from "./util";

// ---- tiny escaping template ----

class Raw {
  constructor(public s: string) {}
  toString() {
    return this.s;
  }
}
type Val = Raw | string | number | boolean | null | undefined | Val[];
const render = (v: Val): string =>
  v instanceof Raw ? v.s : Array.isArray(v) ? v.map(render).join("") : v == null || v === false ? "" : escapeHtml(String(v));
function h(strings: TemplateStringsArray, ...vals: Val[]): Raw {
  let out = strings[0];
  vals.forEach((v, i) => (out += render(v) + strings[i + 1]));
  return new Raw(out);
}

const CSS = `
:root{--paper:#f1ece1;--paper-2:#e8e1d2;--ink:#1c1a16;--muted:#6d6558;--rule:#d3c9b6;--accent:#9b3317;--brass:#a3803f;--glass:rgba(255,255,255,.5);
--serif:"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua",Georgia,serif;--mono:ui-monospace,"SF Mono","JetBrains Mono",Menlo,Consolas,monospace;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--paper:#13120f;--paper-2:#1b1a16;--ink:#ebe4d4;--muted:#9a917f;--rule:#2f2b23;--accent:#e2774c;--brass:#c6a15a;--glass:rgba(255,255,255,.04)}}
*{box-sizing:border-box}html,body{margin:0}body{background:var(--paper);color:var(--ink);font:17px/1.5 var(--serif);-webkit-font-smoothing:antialiased}
a{color:inherit}a:hover{color:var(--accent)}
.mono{font-family:var(--mono);font-size:12px;letter-spacing:.04em}
.caps{font-family:var(--mono);font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
header.mast{display:flex;align-items:baseline;gap:28px;padding:22px clamp(18px,4vw,56px) 16px;border-bottom:1px solid var(--rule)}
.brand{font-style:italic;font-size:30px;letter-spacing:-.01em;text-decoration:none}
.brand b{font-weight:400;color:var(--accent)}
nav{display:flex;gap:20px;flex:1}nav a{text-decoration:none}nav a.on{color:var(--accent);text-decoration:underline;text-underline-offset:5px;text-decoration-thickness:1px}
.who{margin-left:auto;display:flex;gap:14px;align-items:baseline}
main{padding:36px clamp(18px,4vw,56px) 80px}
h1.room{font-weight:400;font-size:clamp(34px,5vw,56px);line-height:1.05;margin:0 0 6px;letter-spacing:-.02em}
h1.room em{color:var(--accent)}
.lede{color:var(--muted);max-width:60ch;margin:0 0 34px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:0;border-top:1px solid var(--ink);border-left:1px solid var(--rule)}
.placard{display:flex;flex-direction:column;min-height:188px;padding:18px 20px 16px;border-right:1px solid var(--rule);border-bottom:1px solid var(--rule);text-decoration:none;position:relative;transition:background .15s}
.placard:hover{background:var(--paper-2);color:inherit}
.placard:hover .t{color:var(--accent)}
.placard .t{font-size:24px;line-height:1.15;margin:14px 0 auto;font-style:italic;overflow-wrap:anywhere}
.placard .foot{display:flex;justify-content:space-between;gap:8px;margin-top:18px}
.pill{display:inline-block;border:1px solid currentColor;border-radius:99px;padding:0 8px;font-family:var(--mono);font-size:10px;letter-spacing:.12em;text-transform:uppercase}
.pill.public{color:var(--accent)}.pill.unlisted{color:var(--brass)}.pill.private{color:var(--muted)}
.empty{display:grid;grid-template-columns:200px 1fr;gap:40px;align-items:center;max-width:900px}
.case-ill{aspect-ratio:3/4;border:1px solid var(--ink);background:linear-gradient(118deg,transparent 40%,var(--glass) 41%,transparent 56%),var(--paper-2);box-shadow:inset 0 0 0 6px var(--paper),inset 0 0 0 7px var(--brass)}
pre{background:var(--paper-2);border-left:2px solid var(--brass);padding:12px 14px;overflow:auto;font:12.5px/1.6 var(--mono)}
form.login{display:flex;gap:10px;flex-wrap:wrap;max-width:620px}
input,select,button{font:13px var(--mono);color:var(--ink);background:var(--paper);border:1px solid var(--ink);border-radius:0;padding:8px 10px}
input[type=password]{flex:1;min-width:260px}
button{cursor:pointer;background:var(--ink);color:var(--paper)}button:hover{background:var(--accent);border-color:var(--accent)}
button.ghost{background:transparent;color:var(--ink);border-color:var(--rule)}
.err{color:var(--accent)}
.more{margin-top:26px}
/* viewer */
body.viewer{height:100vh;display:flex;flex-direction:column}
.plate{display:flex;align-items:center;gap:18px;padding:10px clamp(12px,2vw,24px);border-bottom:1px solid var(--rule);flex-wrap:wrap}
.plate .t{font-style:italic;font-size:21px;line-height:1.2;margin:0;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:46vw}
.plate .ctl{margin-left:auto;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.plate select,.plate button,.plate a.btn{padding:5px 8px;font-size:12px}
a.btn{font:12px var(--mono);text-decoration:none;border:1px solid var(--rule);padding:5px 8px}
.stage{flex:1;padding:clamp(8px,1.4vw,18px);background:var(--paper-2);display:flex;min-height:0}
.glass{flex:1;border:1px solid var(--ink);box-shadow:0 0 0 5px var(--paper),0 0 0 6px var(--brass),0 18px 50px -20px rgba(0,0,0,.45);background:#fff;display:flex;min-height:0}
.glass iframe{flex:1;border:0;width:100%;height:100%;background:#fff}
.privacy{margin:0;padding:4px clamp(12px,2vw,24px);color:var(--muted);background:var(--paper-2);border-top:1px solid var(--rule);font-size:11px}
.notice{max-width:560px;margin:12vh auto;text-align:center}
.notice h1{font-weight:400;font-style:italic;font-size:42px;margin:0 0 8px}
@media (max-width:640px){.empty{grid-template-columns:1fr}.case-ill{width:140px}header.mast{flex-wrap:wrap;gap:14px}}
`;

function nonce(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function page(c: Context<AppEnv>, opts: { title: string; body: Raw; nonce: string; bodyClass?: string; status?: number; script?: string }) {
  const frameSrc = c.env.CONTENT_ORIGIN ? contentOrigin(c) : "'self'";
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${opts.nonce}'`,
    `style-src 'nonce-${opts.nonce}'`,
    "img-src 'self' data:",
    `frame-src ${frameSrc}`,
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  const doc = h`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${opts.title}</title><meta name="referrer" content="no-referrer">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style nonce="${opts.nonce}">${new Raw(CSS)}</style></head>
<body class="${opts.bodyClass ?? ""}">${opts.body}${opts.script ? h`<script nonce="${opts.nonce}">${new Raw(opts.script)}</script>` : ""}</body></html>`;
  return c.html(doc.s, (opts.status ?? 200) as 200, {
    "Content-Security-Policy": csp,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });
}

function masthead(c: Context<AppEnv>, active: "home" | "explore" | "login" | null): Raw {
  const auth = c.get("auth");
  const who = auth
    ? h`<span class="caps">${auth.principal}</span>${
        auth.via === "cookie" ? h`<form method="post" action="/logout"><button class="ghost" type="submit">sign out</button></form>` : ""
      }`
    : h`<a href="/login" class="${active === "login" ? "on" : ""}">sign in</a>`;
  return h`<header class="mast"><a class="brand" href="/">vitrine<b>.</b></a>
<nav><a href="/" class="${active === "home" ? "on" : ""}">Collection</a><a href="/explore" class="${active === "explore" ? "on" : ""}">Explore</a><a href="/api/v1/guide">Guide</a></nav>
<div class="who">${who}</div></header>`;
}

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  const units: [number, string][] = [
    [60, "min"],
    [3600, "hr"],
    [86400, "day"],
    [2592000, "mo"],
    [31536000, "yr"],
  ];
  let [div, name] = units[0];
  for (const u of units) if (s >= u[0]) [div, name] = u;
  const n = Math.floor(s / div);
  return `${n} ${name}${n === 1 || name === "min" || name === "hr" ? "" : "s"} ago`;
}

const catNo = (id: string) => `Nº ${id.slice(0, 4).toUpperCase()}`;

function placard(a: ArtifactRow): Raw {
  return h`<a class="placard" href="/v/${a.id}">
<div class="caps">${catNo(a.id)} · ${a.icon}</div>
<div class="t">${a.title}</div>
<div class="foot"><span class="pill ${a.visibility}">${a.visibility}</span><span class="mono" title="${a.updated_at}">${ago(a.updated_at)}</span></div></a>`;
}

async function listArtifacts(c: Context<AppEnv>, where: string, binds: unknown[]): Promise<ArtifactRow[]> {
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM artifacts WHERE deleted_at IS NULL AND ${where} ORDER BY updated_at DESC, id DESC LIMIT 200`,
  )
    .bind(...binds)
    .all<ArtifactRow>();
  return results;
}

function quickstart(c: Context<AppEnv>): Raw {
  const o = appOrigin(c);
  return h`<pre>curl -X POST ${o}/api/v1/artifacts \\
  -H "Authorization: Bearer $VITRINE_TOKEN" -H "Content-Type: application/json" \\
  -d '{"title":"Hello","files":[{"path":"index.html","content":"&lt;h1&gt;hi&lt;/h1&gt;"}]}'

vitrine publish ./site --title "Hello"        # CLI
claude mcp add --transport http vitrine ${o}/mcp --header "Authorization: Bearer $VITRINE_TOKEN"</pre>`;
}

export const ui = new Hono<AppEnv>();
ui.use("*", authMiddleware);

ui.get("/", async (c) => {
  const n = nonce();
  const auth = c.get("auth");
  if (!auth) {
    return page(c, {
      title: "vitrine",
      nonce: n,
      body: h`${masthead(c, "home")}<main><div class="empty"><div class="case-ill"></div><div>
<h1 class="room">A display case for <em>things agents make.</em></h1>
<p class="lede">Agents publish self-contained HTML here through the API, the CLI or MCP. Every change is an immutable version; every artifact gets a link you can share — or not.</p>
<p><a href="/login">Sign in</a> to see your collection, or browse the <a href="/explore">public wing</a>.</p>${quickstart(c)}</div></div></main>`,
    });
  }
  const items = await listArtifacts(c, "owner = ?", [auth.principal]);
  const body = items.length
    ? h`<div class="grid">${items.map(placard)}</div>`
    : h`<div class="empty"><div class="case-ill"></div><div><p class="lede">The case is empty. Publish something:</p>${quickstart(c)}</div></div>`;
  return page(c, {
    title: "Collection · vitrine",
    nonce: n,
    body: h`${masthead(c, "home")}<main><div class="caps">${items.length} piece${items.length === 1 ? "" : "s"}</div>
<h1 class="room">The <em>collection</em></h1><p class="lede">Everything you have published, newest first. Private pieces are visible only to you.</p>${body}</main>`,
  });
});

ui.get("/explore", async (c) => {
  const items = await listArtifacts(c, "visibility = 'public'", []);
  return page(c, {
    title: "Explore · vitrine",
    nonce: nonce(),
    body: h`${masthead(c, "explore")}<main><div class="caps">public wing · ${items.length} on view</div>
<h1 class="room">On <em>view</em></h1><p class="lede">Artifacts their owners chose to make public.</p>
${items.length ? h`<div class="grid">${items.map(placard)}</div>` : h`<p class="lede">Nothing is on public view yet.</p>`}</main>`,
  });
});

ui.get("/login", (c) => {
  const err = c.req.query("error");
  return page(c, {
    title: "Sign in · vitrine",
    nonce: nonce(),
    body: h`${masthead(c, "login")}<main><h1 class="room">Sign <em>in</em></h1>
<p class="lede">Paste a vitrine token (<span class="mono">vt_…</span>). It is stored in an HttpOnly cookie on this origin only. Create one with <span class="mono">vitrine token create &lt;name&gt;</span>. On a tailnet install you are signed in automatically.</p>
${err ? h`<p class="err">That token was not accepted.</p>` : ""}
<form class="login" method="post" action="/login"><input type="password" name="token" placeholder="vt_…" autocomplete="off" required autofocus><button type="submit">Sign in</button></form></main>`,
  });
});

const SESSION_SECONDS = 30 * 86400;

/**
 * The cookie never holds the pasted token: login mints a session token (ses_…) that expires with the
 * cookie, dies with its parent token, and is revoked by logout.
 */
async function mintSession(c: Context<AppEnv>, found: { principal: string; id: string; parent: string | null }): Promise<string> {
  const secret = randomToken("vt_");
  const id = `${SESSION_PREFIX}${ulid()}`;
  const now = nowIso();
  const expires = new Date(Date.now() + SESSION_SECONDS * 1000).toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO tokens (id, secret_hash, principal, name, created_at) VALUES (?, ?, ?, 'login session', ?)").bind(
      id,
      await sha256Hex(secret),
      found.principal,
      now,
    ),
    c.env.DB.prepare("INSERT INTO token_sessions (token_id, parent_id, expires_at) VALUES (?, ?, ?)").bind(id, found.parent ?? found.id, expires),
  ]);
  return secret;
}

// Login and logout always need same-origin (login CSRF: a foreign page must not sign you in as someone else).
ui.post("/login", async (c) => {
  assertSameOrigin(c);
  const form = await c.req.formData();
  const token = String(form.get("token") ?? "").trim();
  const found = token ? await principalForToken(c.env, token) : null;
  if (!found) return c.redirect("/login?error=1", 303);
  setCookie(c, SESSION_COOKIE, await mintSession(c, found), {
    httpOnly: true,
    sameSite: "Strict",
    secure: new URL(c.req.url).protocol === "https:" || appOrigin(c).startsWith("https:"),
    path: "/",
    maxAge: SESSION_SECONDS,
  });
  return c.redirect("/", 303);
});

ui.post("/logout", async (c) => {
  assertSameOrigin(c);
  const cookie = getCookie(c, SESSION_COOKIE);
  if (cookie) {
    await c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE secret_hash = ? AND substr(id, 1, 4) = ? AND revoked_at IS NULL")
      .bind(nowIso(), await sha256Hex(cookie), SESSION_PREFIX)
      .run();
  }
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.redirect("/", 303);
});

function notice(c: Context<AppEnv>, status: number, title: string, text: string) {
  return page(c, {
    title: `${title} · vitrine`,
    nonce: nonce(),
    status,
    body: h`${masthead(c, null)}<div class="notice"><div class="caps">${status}</div><h1>${title}</h1><p class="lede">${text}</p></div>`,
  });
}

const VIEWER_JS = `
const cfg=JSON.parse(document.getElementById('cfg').textContent);
const sel=document.getElementById('ver');
if(sel)sel.addEventListener('change',()=>{location.href='/v/'+cfg.id+(sel.value===cfg.live?'':'?version='+encodeURIComponent(sel.value))});
const vis=document.getElementById('vis');
if(vis)vis.addEventListener('change',async()=>{vis.disabled=true;const r=await fetch('/api/v1/artifacts/'+cfg.id,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({visibility:vis.value})});if(!r.ok){alert('Could not change visibility: '+(await r.text()))}location.reload()});
const cp=document.getElementById('copy');
if(cp)cp.addEventListener('click',async()=>{await navigator.clipboard.writeText(cfg.viewerUrl);cp.textContent='copied';setTimeout(()=>cp.textContent='copy link',1400)});
const kv='/api/v1/artifacts/'+cfg.id+'/kv';
const CODES={read_only:'read_only',unauthorized:'unauthorized',forbidden:'read_only',not_found:'not_found',payload_too_large:'too_large',invalid_request:'invalid',not_a_number:'not_a_number'};
const fail=(code,msg)=>Object.assign(new Error(msg),{code});
// Storage bridge nonce: minted by the server for this artifact/version and this page load. The frame
// src carries it; the content server injects it only if it verifies for that artifact/version; only
// messages echoing the current nonce are answered. When the frame navigates on its own (second load
// event) the nonce is rotated to a random value the server never injects, so the new page is refused.
// Replies go to '*': the frame is always sandboxed into an opaque ("null") origin
// on both targets and no concrete targetOrigin would match; e.source + the nonce scope the reply.
const rnd=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
let vn=cfg.vn,loads=0;
const frame=document.createElement('iframe');
frame.id='case';frame.setAttribute('sandbox',cfg.sandbox);frame.setAttribute('allow','fullscreen; clipboard-write');
frame.setAttribute('referrerpolicy','no-referrer');frame.title=cfg.title;
frame.addEventListener('load',()=>{if(++loads>1)vn=rnd()});
frame.src=cfg.src+(cfg.src.includes('?')?'&':'?')+'vn='+vn;
document.getElementById('glass').appendChild(frame);
async function op(d){
  if(d.op==='hello')return cfg.viewer;
  const scope=d.scope===undefined||d.scope===null?'shared':d.scope;
  if(scope!=='shared'&&scope!=='user')throw fail('invalid','scope must be "shared" or "user"');
  const key=d.key;
  if(d.op!=='list'&&(typeof key!=='string'||!key))throw fail('invalid','key must be a non-empty string');
  const u=kv+'/'+encodeURIComponent(key)+'?scope='+scope;
  const json=(m,b)=>({method:m,headers:{'content-type':'application/json'},body:JSON.stringify(b)});
  let r;
  if(d.op==='get'){r=await fetch(u+'&optional=1');}
  else if(d.op==='set'){r=await fetch(u,json('PUT',{value:d.value===undefined?null:d.value}));}
  else if(d.op==='incr'){r=await fetch(u,json('POST',{op:'incr',delta:d.delta}));}
  else if(d.op==='delete'){r=await fetch(u,{method:'DELETE'});}
  else if(d.op==='list'){r=await fetch(kv+'?scope='+scope+'&prefix='+encodeURIComponent(d.prefix||''));}
  else throw fail('invalid','unknown op '+d.op);
  const body=await r.json().catch(()=>({}));
  if(!r.ok)throw fail(CODES[body.error]||'error',body.message||('HTTP '+r.status));
  if(d.op==='get')return body.value;
  if(d.op==='list')return body.keys.map(k=>k.key);
  if(d.op==='delete')return body.deleted;
  if(d.op==='incr')return body.value;
  return true;
}
addEventListener('message',async e=>{
  if(e.source!==frame.contentWindow)return;
  const d=e.data;if(!d||d.vitrine!==1||typeof d.op!=='string')return;
  let reply;
  const refused={ok:false,code:'forbidden',error:'vitrine.storage refused: this page was not loaded by the viewer (navigated inside the frame?)'};
  if(d.nonce!==vn)reply=refused;
  else try{reply={ok:true,result:await op(d)}}catch(err){reply={ok:false,code:err&&err.code||'error',error:String(err&&err.message||err)}}
  // the frame may have navigated while the call ran: never hand the result to the next page
  if(d.nonce!==vn)reply=refused;
  e.source.postMessage(Object.assign({vitrine:1,id:d.id},reply),'*');
});`;

ui.get("/v/:id", async (c) => {
  const auth = c.get("auth");
  const a = await getArtifact(c.env, c.req.param("id"));
  if (!a || !canView(a, auth)) {
    return notice(c, 404, "Not in this collection", auth ? "No such artifact, or it is private to someone else." : "No such artifact — or it is private. Sign in to see your own.");
  }
  const vid = c.req.query("version") || a.live_version;
  const v = vid ? await getVersion(c.env, a.id, vid) : null;
  if (!v) return notice(c, 404, "No such version", "That version does not belong to this artifact.");
  const owner = isOwner(a, auth);
  const seg = a.visibility === "private" ? await signSegment(c.env, a.id, v.id) : v.id;
  const src = `${contentOrigin(c)}/a/${a.id}/${seg}/`;
  const { results: versions } = await c.env.DB.prepare(
    "SELECT id, label, created_at FROM versions WHERE artifact_id = ? ORDER BY rowid DESC LIMIT 100",
  )
    .bind(a.id)
    .all<{ id: string; label: string | null; created_at: string }>();
  const n = nonce();
  const cfg = JSON.stringify({
    id: a.id,
    live: a.live_version,
    src,
    sandbox: SANDBOX,
    title: a.title,
    viewerUrl: `${appOrigin(c)}/v/${a.id}`,
    viewer: viewerInfo(a, auth),
    vn: await mintBridgeNonce(c.env, a.id, v.id),
  }).replace(/</g, "\\u003c");
  const verOpts = versions.map(
    (x) =>
      h`<option value="${x.id}" ${x.id === v.id ? new Raw("selected") : ""}>${x.id === a.live_version ? "● live — " : ""}${x.label || x.id.slice(0, 12)} · ${ago(x.created_at)}</option>`,
  );
  const visCtl = owner
    ? h`<select id="vis" title="Visibility">${(["private", "unlisted", "public"] as const).map(
        (o) => h`<option value="${o}" ${o === a.visibility ? new Raw("selected") : ""}>${o}</option>`,
      )}</select>`
    : h`<span class="pill ${a.visibility}">${a.visibility}</span>`;
  return page(c, {
    title: `${a.title} · vitrine`,
    nonce: n,
    bodyClass: "viewer",
    script: VIEWER_JS,
    body: h`<div class="plate"><a class="brand" href="/">v<b>.</b></a>
<div><div class="caps">${catNo(a.id)} · ${a.icon} · ${a.owner}</div><h1 class="t">${a.title}</h1></div>
<div class="ctl"><select id="ver" title="Version">${verOpts}</select>${visCtl}
<button class="ghost" id="copy" type="button">copy link</button><a class="btn" href="${src}" target="_blank" rel="noopener noreferrer">open raw ↗</a></div></div>
<div class="stage"><div class="glass" id="glass"><noscript><p class="notice">The viewer needs JavaScript. <a href="${src}">Open the artifact raw</a>.</p></noscript></div></div>
${auth ? h`<p class="privacy mono" id="privacy">this artifact can see your identity: ${auth.principal}</p>` : ""}
<script type="application/json" id="cfg" nonce="${n}">${new Raw(cfg)}</script>`,
  });
});
