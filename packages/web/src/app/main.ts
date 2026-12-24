// Syscall table for the Blood app. No routes, no rendering policy, no API client.
// Blood calls these. This file only moves bytes between the browser and the module.
export {};

const text = new TextDecoder();
const bytes = new TextEncoder();
const SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";
const HTML_MARK = "@@VITRINE_HTML@@";
const STORE = "vitrine.demo.v1";

let wasm: WebAssembly.Exports;
let memory: WebAssembly.Memory;
let snap = "";
let frame: HTMLIFrameElement | null = null;
let frameKey = "";
let vn = "";
let artifactId = "";
let viewerInfo: { id: string | null; isOwner: boolean; canWrite: boolean } = { id: null, isOwner: false, canWrite: false };
let loads = 0;
let booted = false;

const decode = (ptr: number, len: number) => text.decode(new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0));
const el = (id: string) => document.getElementById(id);

function setText(id: string, value: string) {
  const node = el(id);
  if (node && node.textContent !== value) node.textContent = value;
}
function setHidden(id: string, on: number) {
  const node = el(id);
  if (node) node.hidden = on !== 0;
}
function setClass(id: string, value: string) {
  const node = el(id);
  if (node) node.className = value ? `${node.className.split(" ")[0]} ${value}`.trim() : node.className.split(" ")[0] || "";
  if (id === "body") document.body.className = value;
}
function setValue(id: string, value: string) {
  const node = el(id) as HTMLInputElement | HTMLTextAreaElement | null;
  if (!node || node.value === value || document.activeElement === node) return;
  node.value = value;
}
function focus(id: string) {
  const node = el(id) as HTMLElement | null;
  if (node && document.activeElement !== node) node.focus();
}

function read(ptr: number, len: number): string {
  return len ? decode(ptr, len) : "";
}

let chain: Promise<void> = Promise.resolve();

function turn(event: Record<string, unknown>) {
  const run = chain.then(() => turnNow(event));
  chain = run.then(() => undefined, () => undefined);
  return run;
}

function turnNow(event: Record<string, unknown>) {
  const payload = JSON.stringify({ now_ms: Date.now(), ...event });
  const exp = wasm as {
    vw_turn: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    blood_alloc: (n: number, align: number) => number;
    blood_free: (p: number, n: number) => void;
    memory: WebAssembly.Memory;
  };
  const snapBytes = bytes.encode(snap);
  const eventBytes = bytes.encode(payload);
  const sp = exp.blood_alloc(snapBytes.length || 1, 8) >>> 0;
  const ep = exp.blood_alloc(eventBytes.length || 1, 8) >>> 0;
  new Uint8Array(exp.memory.buffer, sp, snapBytes.length).set(snapBytes);
  new Uint8Array(exp.memory.buffer, ep, eventBytes.length).set(eventBytes);
  let cap = Math.max(65536, snapBytes.length * 2 + 4096);
  let out = exp.blood_alloc(cap, 8) >>> 0;
  let n = exp.vw_turn(sp, snapBytes.length, ep, eventBytes.length, out, cap) >>> 0;
  if (n > cap) {
    exp.blood_free(out, cap);
    cap = n;
    out = exp.blood_alloc(cap, 8) >>> 0;
    n = exp.vw_turn(sp, snapBytes.length, ep, eventBytes.length, out, cap) >>> 0;
  }
  if (n > 0 && n <= cap) snap = text.decode(new Uint8Array(exp.memory.buffer, out, n));
  exp.blood_free(sp, snapBytes.length || 1);
  exp.blood_free(ep, eventBytes.length || 1);
  exp.blood_free(out, cap);
}

function jsonEscape(value: string) {
  return JSON.stringify(value).slice(1, -1);
}

async function onFetch(id: number, op: string, key: string, method: string, url: string, body: string) {
  let payload = body;
  if (payload.includes(HTML_MARK)) {
    const html = (el("studio-html") as HTMLTextAreaElement | null)?.value ?? "";
    payload = payload.replaceAll(HTML_MARK, jsonEscape(html));
  }
  let status = 0;
  let textBody = "";
  try {
    const res = await fetch(url, {
      method,
      headers: payload ? { "content-type": "application/json" } : undefined,
      body: payload || undefined,
    });
    status = res.status;
    textBody = await res.text();
  } catch (err) {
    status = 0;
    textBody = JSON.stringify({ message: err instanceof Error ? err.message : "Request failed." });
  }
  turn({ kind: "reply", arg: op, arg2: String(status), arg3: key, html_head: textBody, html_len: textBody.length });
}

let draftFrame: HTMLIFrameElement | null = null;

function clearFrame() {
  frame?.remove();
  frame = null;
  draftFrame = null;
  frameKey = "";
  loads = 0;
}

function rnd(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function sendDraft() {
  if (!draftFrame) return;
  const html = (el("studio-html") as HTMLTextAreaElement | null)?.value ?? "";
  draftFrame.contentWindow?.postMessage({ demoFrame: 1, type: "html", html }, "*");
}

function mount(src: string, sandbox: string, title: string, nextVn: string, flags: number) {
  const key = `${flags}:${src}:${nextVn}`;
  if (key === frameKey && frame) return;
  clearFrame();
  frameKey = key;
  vn = nextVn;
  const glass = el("glass");
  if (!glass) return;
  const node = document.createElement("iframe");
  node.className = "artifact-frame";
  node.setAttribute("sandbox", sandbox || SANDBOX);
  node.setAttribute("referrerpolicy", "no-referrer");
  node.title = title || "piece";
  node.addEventListener("load", () => {
    if (++loads > 1) vn = rnd();
  });
  if (flags & 2) {
    wireDraft(node);
  } else if (flags & 1 || src.startsWith("blob:")) {
    wireBlob(node, src);
  } else if (src) {
    const join = src.includes("?") ? "&" : "?";
    node.src = nextVn ? `${src}${src.endsWith("/") ? "" : ""}${join}vn=${encodeURIComponent(nextVn)}` : src;
    const m = /\/a\/([^/]+)\//.exec(src);
    artifactId = m?.[1] ?? "";
  }
  glass.append(node);
  frame = node;
}

function wireDraft(node: HTMLIFrameElement) {
  draftFrame = node;
  const onMessage = (event: MessageEvent) => {
    if (event.source !== node.contentWindow) return;
    const data = event.data as { demoFrame?: number; type?: string } | null;
    if (!data || data.demoFrame !== 1 || data.type !== "ready") return;
    sendDraft();
  };
  window.addEventListener("message", onMessage);
  node.addEventListener("load", () => { if (draftFrame === node) setTimeout(sendDraft, 30); });
  node.src = "/app/frame.html";
}

function wireBlob(node: HTMLIFrameElement, src: string) {
  const onMessage = (event: MessageEvent) => {
    if (event.source !== node.contentWindow) return;
    const data = event.data as { demoFrame?: number; type?: string } | null;
    if (!data || data.demoFrame !== 1 || data.type !== "ready") return;
    window.removeEventListener("message", onMessage);
    void fetch(src).then((r) => r.text()).then((html) => {
      node.contentWindow?.postMessage({ demoFrame: 1, type: "html", html }, "*");
    });
  };
  window.addEventListener("message", onMessage);
  node.src = "/app/frame.html";
}

const CODES: Record<string, string> = {
  read_only: "read_only",
  unauthorized: "unauthorized",
  forbidden: "forbidden",
  not_found: "not_found",
  payload_too_large: "too_large",
  invalid_request: "invalid",
  not_a_number: "not_a_number",
};

async function bridgeOp(data: Record<string, unknown>) {
  if (data.op === "hello") return viewerInfo;
  const scope = data.scope == null ? "shared" : data.scope;
  if (scope !== "shared" && scope !== "user") throw Object.assign(new Error('scope must be "shared" or "user"'), { code: "invalid" });
  const key = data.key;
  if (data.op !== "list" && (typeof key !== "string" || !key)) throw Object.assign(new Error("key must be a non-empty string"), { code: "invalid" });
  const base = `/api/v1/artifacts/${encodeURIComponent(artifactId)}/kv`;
  const u = `${base}/${encodeURIComponent(String(key))}?scope=${scope}`;
  let res: Response;
  if (data.op === "get") res = await fetch(`${u}&optional=1`);
  else if (data.op === "set") res = await fetch(u, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: data.value ?? null }) });
  else if (data.op === "incr") res = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "incr", delta: data.delta }) });
  else if (data.op === "delete") res = await fetch(u, { method: "DELETE" });
  else if (data.op === "list") res = await fetch(`${base}?scope=${scope}&prefix=${encodeURIComponent(String(data.prefix || ""))}`);
  else throw Object.assign(new Error("unknown op " + data.op), { code: "invalid" });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw Object.assign(new Error(String(body.message || "HTTP " + res.status)), { code: CODES[String(body.error)] || "error" });
  if (data.op === "get") return body.value;
  if (data.op === "list") return (body.keys as { key: string }[]).map((k) => k.key);
  if (data.op === "delete") return body.deleted;
  if (data.op === "incr") return body.value;
  return true;
}

window.addEventListener("message", async (event) => {
  if (!frame || event.source !== frame.contentWindow) return;
  const data = event.data as Record<string, unknown> | null;
  if (!data || data.vitrine !== 1 || typeof data.op !== "string") return;
  const refused = { ok: false, code: "forbidden", error: "vitrine.storage refused: this page was not loaded by the viewer (navigated inside the frame?)" };
  let reply: Record<string, unknown> = refused;
  if (data.nonce === vn) {
    try {
      reply = { ok: true, result: await bridgeOp(data) };
    } catch (err) {
      const e = err as { code?: string; message?: string };
      reply = { ok: false, code: e.code || "error", error: String(e.message || e) };
    }
  }
  if (data.nonce !== vn) reply = refused;
  frame.contentWindow?.postMessage({ vitrine: 1, id: data.id, ...reply }, "*");
});

function imports() {
  const str = (p: number, n: number) => read(p, n);
  return {
    vw_text: (a: number, b: number, c: number, d: number) => setText(str(a, b), str(c, d)),
    vw_attr: (a: number, b: number, c: number, d: number, e: number, f: number) => {
      el(str(a, b))?.setAttribute(str(c, d), str(e, f));
    },
    vw_hidden: (a: number, b: number, on: number) => setHidden(str(a, b), on),
    vw_class: (a: number, b: number, c: number, d: number) => setClass(str(a, b), str(c, d)),
    vw_title: (a: number, b: number) => { document.title = str(a, b); },
    vw_nav: (a: number, b: number, replace: number) => {
      const path = str(a, b);
      if (path === location.pathname + location.search) return;
      if (replace) history.replaceState({}, "", path);
      else history.pushState({}, "", path);
    },
    vw_focus: (a: number, b: number) => focus(str(a, b)),
    vw_value: (a: number, b: number, c: number, d: number) => {
      const id = str(a, b);
      const value = str(c, d);
      if (id === "studio-html") {
        const node = el("studio-html") as HTMLTextAreaElement | null;
        if (node && node.value !== value) node.value = value;
        sendDraft();
        return;
      }
      setValue(id, value);
    },
    vw_clear: (a: number, b: number) => { const node = el(str(a, b)); if (node) node.replaceChildren(); },
    vw_node: (p: number, pl: number, t: number, tl: number, i: number, il: number, x: number, xl: number, h: number, hl: number, act: number, al: number, arg: number, arl: number) => {
      const parent = el(str(p, pl));
      if (!parent) return;
      const tag = str(t, tl) || "button";
      const node = document.createElement(tag);
      const id = str(i, il);
      if (id) node.id = id;
      node.textContent = str(x, xl);
      const href = str(h, hl);
      if (href && node instanceof HTMLAnchorElement) node.href = href;
      const action = str(act, al);
      const extra = str(arg, arl);
      if (action) node.dataset.act = action;
      if (extra) node.dataset.arg = extra;
      if (tag === "button") (node as HTMLButtonElement).type = "button";
      const place = parent.id;
      if (place === "card-actions") node.className = parent.children.length === 0 ? "btn btn-primary" : "btn btn-ghost";
      else if (place === "plate-actions") node.className = "btn btn-ghost btn-small";
      else if (place === "vis-edit") node.className = "seg";
      else if (place === "nav") node.className = "nav-link";
      parent.append(node);
    },
    vw_row: (i: number, il: number, t: number, tl: number, m: number, ml: number, on: number) => {
      const parent = el("rows");
      if (!parent) return;
      const id = str(i, il);
      const node = document.createElement("button");
      node.type = "button";
      node.id = `row-${id}`;
      node.className = on ? "row on" : "row";
      node.dataset.act = "open";
      node.dataset.arg = id;
      const title = document.createElement("span");
      title.className = "row-title";
      title.textContent = str(t, tl);
      const meta = document.createElement("span");
      meta.className = "row-meta";
      meta.textContent = str(m, ml);
      node.append(title, meta);
      parent.append(node);
    },
    vw_version: (i: number, il: number, l: number, ll: number, m: number, ml: number, live: number, on: number) => {
      const parent = el("versions");
      if (!parent) return;
      const id = str(i, il);
      const node = document.createElement("button");
      node.type = "button";
      node.id = `ver-${id}`;
      node.className = `ver${on ? " on" : ""}${live ? " live" : ""}`;
      node.dataset.act = "version";
      node.dataset.arg = id;
      const label = document.createElement("span");
      label.className = "ver-label";
      label.textContent = str(l, ll);
      const meta = document.createElement("span");
      meta.className = "ver-meta";
      meta.textContent = live ? `live · ${str(m, ml)}` : str(m, ml);
      node.append(label, meta);
      parent.append(node);
    },
    vw_cmd: (i: number, il: number, l: number, ll: number, h: number, hl: number) => {
      const parent = el("commands");
      if (!parent) return;
      const id = str(i, il);
      const node = document.createElement("button");
      node.type = "button";
      node.id = `cmd-${id}`;
      node.className = "cmd";
      node.dataset.act = id;
      const label = document.createElement("span");
      label.className = "cmd-label";
      label.textContent = str(l, ll);
      const hint = document.createElement("span");
      hint.className = "cmd-hint";
      hint.textContent = str(h, hl);
      node.append(label, hint);
      parent.append(node);
    },
    vw_mount: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, flags: number) => {
      mount(str(a, b), str(c, d), str(e, f), str(g, h), flags);
    },
    vw_unmount: () => clearFrame(),
    vw_bridge_cfg: (a: number, b: number, c: number, d: number, e: number, f: number) => {
      artifactId = str(a, b);
      vn = str(e, f);
      try { viewerInfo = JSON.parse(str(c, d)); } catch { viewerInfo = { id: null, isOwner: false, canWrite: false }; }
    },
    vw_fetch: (id: number, op: number, ol: number, key: number, kl: number, method: number, ml: number, url: number, ul: number, body: number, bl: number) => {
      void onFetch(id, str(op, ol), str(key, kl), str(method, ml), str(url, ul), str(body, bl));
    },
    vw_open: (a: number, b: number) => window.open(str(a, b), "_blank", "noopener"),
    vw_copy: (a: number, b: number) => void navigator.clipboard?.writeText(str(a, b)),
    vw_logout: () => (el("logout-form") as HTMLFormElement | null)?.submit(),
    vw_store_get: () => 0,
    vw_store_set: (a: number, b: number, c: number, d: number) => {
      try { localStorage.setItem(str(a, b), str(c, d)); } catch { /* private mode */ }
    },
  };
}

document.addEventListener("click", (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = (event.target as Element | null)?.closest?.("a");
  if (anchor) {
    const href = anchor.getAttribute("href");
    if (href && href.startsWith("/") && !href.startsWith("//") && anchor.target !== "_blank") {
      event.preventDefault();
      turn({ kind: "navigate", arg: href });
      return;
    }
  }
  const node = (event.target as Element | null)?.closest?.("[data-act]") as HTMLElement | null;
  if (!node) return;
  if (node.id === "studio-submit") return;
  event.preventDefault();
  turn({ kind: node.dataset.act || "", arg: node.dataset.arg || "" });
});

el("studio-submit")?.addEventListener("click", () => {
  const html = (el("studio-html") as HTMLTextAreaElement).value;
  const vis = (document.querySelector("#vis-edit .on") as HTMLElement | null)?.dataset.arg || "private";
  turn({
    kind: "save",
    arg: (el("studio-title") as HTMLInputElement).value.trim(),
    arg2: vis,
    arg3: (el("studio-label") as HTMLInputElement).value,
    html_head: html.slice(0, 65536),
    html_len: html.length,
  });
});

el("search")?.addEventListener("input", () => turn({ kind: "search", arg: (el("search") as HTMLInputElement).value }));
el("palette-q")?.addEventListener("input", () => turn({ kind: "palette", arg: "query", arg2: (el("palette-q") as HTMLInputElement).value }));

el("plate-vis")?.addEventListener("change", () => {
  turn({ kind: "visibility", arg: (el("plate-vis") as HTMLSelectElement).value });
});

el("studio-html")?.addEventListener("input", sendDraft);

el("palette")?.addEventListener("mousedown", (event) => {
  if (event.target === el("palette")) turn({ kind: "palette", arg: "close" });
});
el("confirm")?.addEventListener("mousedown", (event) => {
  if (event.target === el("confirm")) turn({ kind: "confirm-no" });
});

window.addEventListener("keydown", (event) => {
  const typing = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement;
  const chord = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k";
  if (typing && event.key !== "Escape" && !chord) return;
  const mods = [event.metaKey ? "meta" : "", event.ctrlKey ? "ctrl" : "", event.shiftKey ? "shift" : ""].filter(Boolean).join("+");
  if (chord || (!typing && event.key === "/")) event.preventDefault();
  turn({ kind: "key", arg: event.key, arg2: mods });
});

window.addEventListener("popstate", () => turn({ kind: "pop", path: location.pathname + location.search }));

async function boot() {
  const url = new URL("/app/app.wasm", location.href);
  const { instance } = await WebAssembly.instantiateStreaming(fetch(url), { env: imports() });
  wasm = instance.exports;
  memory = wasm.memory as WebAssembly.Memory;
  (wasm.__wasm_call_ctors as () => void)();
  let mode = "demo";
  let writable = "0";
  try {
    const res = await fetch("/api/v1/health", { headers: { accept: "application/json" } });
    if (res.ok && (res.headers.get("content-type") ?? "").includes("json")) {
      const body = (await res.json()) as { ok?: boolean; publish?: boolean };
      if (body.ok === true) {
        mode = "live";
        writable = "1";
      } else writable = body.publish === true ? "1" : "0";
    }
  } catch { /* static host */ }
  const store = mode === "demo" ? localStorage.getItem(STORE) ?? "" : "";
  booted = true;
  turn({ kind: "boot", arg: mode, arg2: writable, path: location.pathname + location.search, html_head: store, html_len: store.length });
}

boot().catch((err) => {
  setText("card-title", "vitrine could not start");
  setText("card-body", err instanceof Error ? err.message : String(err));
  setHidden("card", 0);
});

void booted;
