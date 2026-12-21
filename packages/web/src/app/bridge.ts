// Sandboxed artifact frame + storage bridge. Mirrors the protocol in packages/server/src/content.ts:
// the iframe is created with the server's sandbox list, the per-load bridge nonce rides in `?vn=`,
// replies go to e.source with targetOrigin '*' (the frame is an opaque origin), and the nonce is
// rotated when the frame navigates on its own so a page reached inside the frame gets no storage.
import { SANDBOX, type ViewerData } from "./transport";

interface BridgeConfig {
  id: string;
  src: string;
  sandbox: string;
  title: string;
  viewer: ViewerData["viewer"];
  vn: string;
  mode: "live" | "demo";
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

const rnd = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

/**
 * Loads a URL into a sandboxed frame. Server content URLs go straight in; demo-published pages are
 * blob: URLs, which would inherit the app shell's strict CSP (blocking the page's own inline
 * script/style), so those mount through /demo/frame.html, a sandboxed helper served with a
 * permit-all-for-artifact CSP that receives the HTML over postMessage.
 */
export function attachFrame(frame: HTMLIFrameElement, url: string, opts: { onReady?: () => void } = {}): void {
  if (!url.startsWith("blob:")) {
    frame.src = url;
    return;
  }
  const onMessage = (e: MessageEvent) => {
    if (e.source !== frame.contentWindow) return;
    const d = e.data as { demoFrame?: number; type?: string } | null;
    if (!d || d.demoFrame !== 1 || d.type !== "ready") return;
    window.removeEventListener("message", onMessage);
    void fetch(url)
      .then((r) => r.text())
      .then((html) => {
        frame.contentWindow?.postMessage({ demoFrame: 1, type: "html", html }, "*");
        opts.onReady?.();
      })
      .catch(() => opts.onReady?.());
  };
  window.addEventListener("message", onMessage);
  frame.src = "/demo/frame.html";
}

export function mountViewerFrame(glass: HTMLElement, data: ViewerData, mode: "live" | "demo"): HTMLIFrameElement {
  const cfg: BridgeConfig = {
    id: data.artifact.id,
    src: data.src,
    sandbox: data.sandbox || SANDBOX,
    title: data.artifact.title,
    viewer: data.viewer,
    vn: data.vn,
    mode,
  };
  const kv = `/api/v1/artifacts/${encodeURIComponent(cfg.id)}/kv`;
  let vn = cfg.vn;
  let loads = 0;

  const frame = document.createElement("iframe");
  frame.id = "case";
  frame.className = "artifact-frame";
  frame.setAttribute("sandbox", cfg.sandbox);
  frame.setAttribute("allow", "fullscreen; clipboard-write");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = cfg.title;
  frame.addEventListener("load", () => {
    frame.classList.add("loaded");
    if (++loads > 1) vn = rnd();
  });
  if (mode === "demo" && cfg.src.startsWith("blob:")) {
    attachFrame(frame, cfg.src);
  } else {
    frame.src = cfg.vn ? cfg.src + (cfg.src.includes("?") ? "&" : "?") + "vn=" + encodeURIComponent(cfg.vn) : cfg.src;
  }
  glass.append(frame);

  if (mode === "demo") return frame;

  async function op(d: Record<string, any>) {
    if (d.op === "hello") return cfg.viewer;
    const scope = d.scope === undefined || d.scope === null ? "shared" : d.scope;
    if (scope !== "shared" && scope !== "user") throw fail("invalid", 'scope must be "shared" or "user"');
    const key = d.key;
    if (d.op !== "list" && (typeof key !== "string" || !key)) throw fail("invalid", "key must be a non-empty string");
    const u = kv + "/" + encodeURIComponent(key) + "?scope=" + scope;
    const json = (method: string, body: unknown): RequestInit => ({
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    let r: Response;
    if (d.op === "get") r = await fetch(u + "&optional=1");
    else if (d.op === "set") r = await fetch(u, json("PUT", { value: d.value === undefined ? null : d.value }));
    else if (d.op === "incr") r = await fetch(u, json("POST", { op: "incr", delta: d.delta }));
    else if (d.op === "delete") r = await fetch(u, { method: "DELETE" });
    else if (d.op === "list") r = await fetch(kv + "?scope=" + scope + "&prefix=" + encodeURIComponent(d.prefix || ""));
    else throw fail("invalid", "unknown op " + d.op);
    const body = (await r.json().catch(() => ({}))) as Record<string, any>;
    if (!r.ok) throw fail(CODES[body.error as string] || "error", body.message || "HTTP " + r.status);
    if (d.op === "get") return body.value;
    if (d.op === "list") return (body.keys as { key: string }[]).map((k) => k.key);
    if (d.op === "delete") return body.deleted;
    if (d.op === "incr") return body.value;
    return true;
  }

  window.addEventListener("message", async (e: MessageEvent) => {
    if (e.source !== frame.contentWindow) return;
    const d = e.data as Record<string, any> | null;
    if (!d || d.vitrine !== 1 || typeof d.op !== "string") return;
    let reply: Record<string, unknown>;
    const refused = {
      ok: false,
      code: "forbidden",
      error: "vitrine.storage refused: this page was not loaded by the viewer (navigated inside the frame?)",
    };
    if (d.nonce !== vn) reply = refused;
    else {
      try {
        reply = { ok: true, result: await op(d) };
      } catch (err) {
        const e2 = err as { code?: string; message?: string };
        reply = { ok: false, code: e2.code || "error", error: String(e2.message || e2) };
      }
    }
    // The frame may have navigated while the call ran: never hand the result to the next page.
    if (d.nonce !== vn) reply = refused;
    e.source?.postMessage(Object.assign({ vitrine: 1, id: d.id }, reply), "*");
  });

  return frame;
}
