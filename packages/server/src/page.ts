// Small server-rendered pages that must work without the app: the approval page and the front door.
// No scripts at all. Everything a request supplied is escaped by `html`.
import { b64urlEncode, escapeHtml } from "./util";

class Html {
  constructor(readonly text: string) {}
}
type Part = string | number | Html | null | false | Part[];

const render = (p: Part): string =>
  p === null || p === false ? "" : p instanceof Html ? p.text : Array.isArray(p) ? p.map(render).join("") : escapeHtml(String(p));

/** Tagged template: interpolated strings are escaped, nested `html` is not. */
export const html = (strings: TemplateStringsArray, ...parts: Part[]): Html =>
  new Html(strings.reduce((out, s, i) => out + render(parts[i - 1] ?? null) + s));

const CSS = `
:root{color-scheme:light dark;--paper:#f1ece1;--card:#f8f4ea;--ink:#1c1a16;--muted:#6d6558;--rule:#d3c9b6;--accent:#9b3317;--accent-ink:#fff8f2}
@media (prefers-color-scheme:dark){:root{--paper:#13120f;--card:#1d1b16;--ink:#ebe4d4;--muted:#9a917f;--rule:#2f2b23;--accent:#e2774c;--accent-ink:#1a0e08}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:34rem;margin:0 auto;padding:clamp(1.5rem,6vw,4rem) 1.25rem}
h1{font:500 clamp(1.6rem,5vw,2.1rem)/1.2 "Iowan Old Style",Palatino,Georgia,serif;margin:0 0 1rem;overflow-wrap:anywhere}
h2{font-size:1rem;margin:2rem 0 .5rem}
p{margin:0 0 1rem}
a{color:var(--accent)}
.muted{color:var(--muted)}
.card{background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:1rem 1.25rem;margin:0 0 1.25rem}
.card p:last-child{margin:0}
.warn{border-color:var(--accent)}
.code{font:600 1.75rem/1.2 ui-monospace,Menlo,monospace;letter-spacing:.08em;margin:.25rem 0}
dl{margin:0}dt{color:var(--muted);font-size:.875rem}dd{margin:0 0 .75rem;overflow-wrap:anywhere}dd:last-child{margin:0}
ul{margin:0 0 1rem;padding-left:1.25rem}
form{margin:0}
.actions{display:flex;flex-wrap:wrap;gap:.75rem}
button,.button{font:inherit;font-weight:600;padding:.7rem 1.4rem;min-height:44px;border-radius:8px;border:1px solid var(--rule);background:transparent;color:var(--ink);cursor:pointer;text-decoration:none;display:inline-block}
.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
input[type=text],input[type=password]{font:inherit;width:100%;padding:.7rem;min-height:44px;border:1px solid var(--rule);border-radius:8px;background:var(--card);color:var(--ink);margin:0 0 1rem}
label{display:block;margin:0 0 .35rem}
.check{display:flex;gap:.6rem;align-items:center;min-height:44px;margin:0 0 .75rem}
.check input{width:1.25rem;height:1.25rem;flex:none;accent-color:var(--accent)}
.row{display:flex;justify-content:space-between;align-items:center;gap:1rem;padding:.75rem 0;border-top:1px solid var(--rule)}
.row div{min-width:0;overflow-wrap:anywhere}
pre{overflow-x:auto;background:var(--card);border:1px solid var(--rule);border-radius:8px;padding:.75rem;font:.875rem/1.45 ui-monospace,Menlo,monospace}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
`;

/** `next` sends the browser on to another address (an OAuth client's callback) as soon as the page shows. */
export function page(title: string, body: Html, opts: { status?: number; next?: string } = {}): Response {
  const nonce = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const doc = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · vitrine</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
${opts.next ? html`<meta http-equiv="refresh" content="0;url=${opts.next}">` : null}
<style nonce="${nonce}">${new Html(CSS)}</style>
</head>
<body><main>${body}</main></body>
</html>
`;
  return new Response(doc.text, {
    status: opts.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      // `same-origin`, so the forms' POSTs carry a real Origin (see ui.ts).
      "Referrer-Policy": "same-origin",
      "Cache-Control": "no-store",
    },
  });
}
