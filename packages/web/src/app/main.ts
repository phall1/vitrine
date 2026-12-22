// vitrine app: collection, explore, publish, login, viewer. Vanilla TS + DOM, no framework.
// Talks to the server through /api/v1, or runs entirely in the browser (demo mode) on a static host.
import { attachFrame, mountViewerFrame } from "./bridge";
import {
  ApiError,
  ICONS,
  VISIBILITIES,
  ago,
  catNo,
  createTransport,
  previewSrc,
  type Artifact,
  type PublishInput,
  type Transport,
  type ViewerData,
  type Visibility,
  type WhoAmI,
} from "./transport";

// ---- tiny DOM helpers ----

type Child = Node | string | number | null | undefined | false | Child[];
type Attrs = Record<string, any>;

function append(el: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(el, child);
    else if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") el.className = String(value);
      else if (key === "dataset") Object.assign(el.dataset, value);
      else if (key === "on") {
        for (const [event, fn] of Object.entries(value as Record<string, EventListener>)) el.addEventListener(event, fn);
      } else if (key === "text") el.textContent = String(value);
      else if (key === "value" && "value" in el) (el as HTMLInputElement).value = String(value);
      else if (key === "checked" && "checked" in el) (el as HTMLInputElement).checked = Boolean(value);
      else if (key === "disabled" && "disabled" in el) (el as HTMLButtonElement).disabled = Boolean(value);
      else if (value === true) el.setAttribute(key, "");
      else el.setAttribute(key, String(value));
    }
  }
  append(el, children);
  return el;
}

const svg = (markup: string, className: string): HTMLSpanElement => {
  const span = document.createElement("span");
  span.className = className;
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = markup;
  return span;
};

const BRAND_MARK = `<svg viewBox="0 0 32 32" aria-hidden="true">
<rect width="32" height="32" rx="7" fill="#1c1a16"/>
<rect x="8.5" y="5.5" width="15" height="21" rx="1" fill="#2a2620" stroke="#c6a15a" stroke-width="2"/>
<path d="M12.5 20.5 19.5 10" stroke="#f1ece1" stroke-width="1.8" stroke-linecap="round" opacity=".8"/>
<path d="M15.5 21.5 19.5 15.5" stroke="#f1ece1" stroke-width="1.2" stroke-linecap="round" opacity=".45"/>
<rect x="6" y="26" width="20" height="2.5" rx="1" fill="#e2774c"/>
</svg>`;

const brandMark = (cls = "brand-mark") => svg(BRAND_MARK, cls);

// ---- app state + routing ----

const root = document.getElementById("root")!;
let transport: Transport;
let me: WhoAmI | null = null;
let renderSeq = 0;

type Route =
  | { name: "home" }
  | { name: "explore" }
  | { name: "publish" }
  | { name: "login" }
  | { name: "viewer"; id: string; version?: string }
  | { name: "notfound" };

function parseRoute(): Route {
  const path = location.pathname.replace(/\/+$/, "") || "/";
  const version = new URLSearchParams(location.search).get("version") ?? undefined;
  let sub: string | null = null;
  if (path === "/app") sub = "/";
  else if (path.startsWith("/app/")) sub = path.slice(4);
  else if (path === "/explore") return { name: "explore" };
  else if (path === "/publish") return { name: "publish" };
  else if (path === "/login") return { name: "login" };
  else if (path.startsWith("/v/")) sub = path.slice(3);
  else if (path === "/" || path === "/index.html") return { name: "home" };
  if (sub === null) return { name: "notfound" };
  if (sub === "/" || sub === "") return { name: "home" };
  if (sub === "/explore") return { name: "explore" };
  if (sub === "/publish") return { name: "publish" };
  if (sub === "/login") return { name: "login" };
  const m = /^\/v\/([^/]+)$/.exec(sub) ?? /^\/v\/([^/]+)$/.exec(path.startsWith("/v/") ? path : "");
  if (m && m[1]) return { name: "viewer", id: decodeURIComponent(m[1]), version };
  return { name: "notfound" };
}

function navigate(to: string, opts: { replace?: boolean } = {}): void {
  if (opts.replace) history.replaceState({}, "", to);
  else history.pushState({}, "", to);
  renderRoute();
}

const TITLES: Record<string, string> = {
  home: "Collection · vitrine",
  explore: "Explore · vitrine",
  publish: "Publish · vitrine",
  login: "Sign in · vitrine",
  notfound: "Not found · vitrine",
};

function renderRoute(): void {
  const seq = ++renderSeq;
  const route = parseRoute();
  document.body.classList.toggle("viewer-mode", route.name === "viewer");
  if (route.name === "viewer") {
    void renderViewer(route, seq);
    return;
  }
  document.title = TITLES[route.name] ?? "vitrine";
  const view = h("main", { class: "app-main", id: "view" });
  root.replaceChildren(h("div", { class: "app-shell" }, appHeader(route), view));
  switch (route.name) {
    case "home":
      void renderCollection(view, seq);
      break;
    case "explore":
      void renderExplore(view, seq);
      break;
    case "publish":
      renderPublish(view);
      break;
    case "login":
      renderLogin(view);
      break;
    default:
      view.append(noticeBlock("404", "Off the floor", "That page is not part of the exhibition.", [
        ["Back to the collection", "/app/"],
        ["Explore", "/app/explore"],
      ]));
  }
}

// ---- header ----

function appHeader(route: Route): HTMLElement {
  const active: Record<string, string> = {
    home: "/app/",
    explore: "/app/explore",
    publish: "/app/publish",
  };
  const navItems: [string, string][] = [
    ["Collection", "/app/"],
    ["Explore", "/app/explore"],
  ];
  if (transport.writable) navItems.push(["Publish", "/app/publish"]);
  const navLinks = navItems.map(([label, href]) =>
    h("a", { href, class: `nav-link${active[route.name] === href ? " on" : ""}` }, label),
  );
  const guideHref =
    transport.mode === "live" ? "/api/v1/guide" : "https://github.com/phall1/vitrine/blob/main/docs/GUIDE.md";
  navLinks.push(
    h("a", { href: guideHref, target: "_blank", rel: "noopener", class: "nav-link nav-external" }, "Guide", h("span", { "aria-hidden": "true" }, " ↗")),
  );

  let who: Child[];
  if (transport.mode === "demo") {
    who = [
      h(
        "span",
        {
          class: "mode-chip",
          title: transport.writable
            ? "No server detected. Everything you publish stays in this browser (localStorage)."
            : "No server detected. This demo is read-only: the sample collection is local to this browser and publishing is disabled.",
        },
        h("i", { "aria-hidden": "true" }),
        transport.writable ? "demo · local only" : "demo · read-only",
      ),
    ];
  } else if (me) {
    who = [
      h("span", { class: "who", title: me.via === "cookie" ? "Signed in with a browser session" : `Signed in via ${me.via}` }, me.principal),
      me.via === "cookie" || me.via === "tailscale" || me.via === "access" || me.via === "header"
        ? h(
            "button",
            {
              type: "button",
              class: "btn btn-ghost btn-small",
              on: { click: () => transport.logout() },
              title: me.via === "cookie" ? "Sign out" : "Sign out of this browser session",
            },
            "Sign out",
          )
        : null,
    ];
  } else {
    who = [h("a", { href: "/app/login", class: "btn btn-ghost btn-small" }, "Sign in")];
  }

  return h(
    "header",
    { class: "mast" },
    h("a", { class: "brand", href: "/app/", "aria-label": "vitrine collection" }, brandMark(), h("span", { class: "brand-word" }, "vitrine", h("b", null, "."))),
    h("nav", { class: "app-nav", "aria-label": "Primary" }, navLinks),
    h("div", { class: "who-box" }, who),
  );
}

// ---- small view pieces ----

function pageHead(caps: string, title: Child[], lede: string): HTMLElement {
  return h(
    "div",
    { class: "page-head" },
    h("p", { class: "caps eyebrow" }, caps),
    h("h1", { class: "room-title" }, title),
    h("p", { class: "lede" }, lede),
  );
}

function noticeBlock(caps: string, title: string, text: string, actions: [string, string][] = []): HTMLElement {
  return h(
    "section",
    { class: "notice" },
    h("p", { class: "caps eyebrow" }, caps),
    h("h1", { class: "room-title" }, title),
    h("p", { class: "lede" }, text),
    actions.length
      ? h(
          "div",
          { class: "row-actions" },
          actions.map(([label, href], i) =>
            h("a", { href, class: i === 0 ? "btn btn-primary" : "btn btn-ghost" }, label),
          ),
        )
      : null,
  );
}

function skeletonGrid(n = 6): HTMLElement {
  return h(
    "div",
    { class: "placard-grid", "aria-hidden": "true" },
    Array.from({ length: n }, () =>
      h(
        "div",
        { class: "placard skeleton-card" },
        h("div", { class: "placard-case skeleton-block" }),
        h(
          "div",
          { class: "placard-body" },
          h("div", { class: "skeleton-line short" }),
          h("div", { class: "skeleton-line" }),
          h("div", { class: "skeleton-line short" }),
        ),
      ),
    ),
  );
}

function errorBlock(err: unknown): HTMLElement {
  const message = err instanceof Error ? err.message : "Something went wrong.";
  return noticeBlock("Error", "Couldn't open the case", message, [["Try again", location.pathname + location.search]]);
}

function placardGrid(items: Artifact[]): HTMLElement {
  return h(
    "div",
    { class: "placard-grid" },
    items.map((a, i) => placard(a, i)),
  );
}

function placard(a: Artifact, index: number): HTMLElement {
  const frame = h("iframe", {
    sandbox: "allow-scripts",
    loading: "lazy",
    referrerpolicy: "no-referrer",
    title: `${a.title} preview`,
    tabindex: "-1",
  });
  frame.addEventListener("load", () => frame.classList.add("loaded"));
  attachFrame(frame, previewSrc(a));
  const card = h(
    "a",
    { class: "placard", href: `/app/v/${a.id}` },
    h("div", { class: "placard-case" }, frame, h("span", { class: "placard-glint", "aria-hidden": "true" })),
    h(
      "div",
      { class: "placard-body" },
      h("p", { class: "caps placard-no" }, `${catNo(a.id)} · ${a.icon}`),
      h("h3", { class: "placard-title" }, a.title),
      h(
        "div",
        { class: "placard-foot" },
        h("span", { class: `pill ${a.visibility}` }, a.visibility),
        h("span", { class: "mono muted", title: a.updated_at }, ago(a.updated_at)),
      ),
    ),
  );
  card.style.setProperty("--i", String(Math.min(index, 11)));
  return card;
}

const QUICKSTART = () => `curl -X POST ${location.origin}/api/v1/artifacts \\
  -H "Authorization: Bearer $VITRINE_TOKEN" -H "Content-Type: application/json" \\
  -d '{"title":"Hello","files":[{"path":"index.html","content":"<h1>hi</h1>"}]}'`;

function quickstartBlock(): HTMLElement {
  return h("pre", { class: "quickstart" }, h("code", null, QUICKSTART()));
}

// ---- collection ----

function signedOutHero(): HTMLElement {
  return h(
    "section",
    { class: "signed-out reveal-in" },
    h("div", { class: "case-ill", "aria-hidden": "true" }),
    h(
      "div",
      { class: "signed-out-copy" },
      h("p", { class: "caps eyebrow" }, "Private collection"),
      h("h1", { class: "room-title" }, "Your collection is ", h("em", null, "behind the glass.")),
      h(
        "p",
        { class: "lede" },
        "Sign in with a vitrine token to see everything you have published here, or browse the public wing. On a tailnet install you are signed in automatically.",
      ),
      h(
        "div",
        { class: "row-actions" },
        h("a", { class: "btn btn-primary", href: "/app/login" }, "Sign in"),
        h("a", { class: "btn btn-ghost", href: "/app/explore" }, "Browse Explore"),
      ),
      quickstartBlock(),
    ),
  );
}

async function renderCollection(view: HTMLElement, seq: number): Promise<void> {
  if (transport.mode === "live" && !me) {
    view.append(signedOutHero());
    return;
  }
  view.append(
    pageHead(
      "Your pieces",
      ["The ", h("em", null, "collection")],
      "Everything you have published, newest first. Private pieces are visible only to you.",
    ),
  );
  const host = h("div", { class: "list-host" }, skeletonGrid(3));
  view.append(host);
  try {
    const items = await transport.list("mine");
    if (seq !== renderSeq) return;
    if (!items.length) {
      host.replaceChildren(
        h(
          "div",
          { class: "empty" },
          h("div", { class: "case-ill", "aria-hidden": "true" }),
          h(
            "div",
            null,
            h("h2", { class: "empty-title" }, "The case is empty."),
            h(
              "p",
              { class: "lede" },
              transport.writable
                ? "Publish a self-contained HTML page and it will appear here, in a sandboxed frame, with a link you can share."
                : "There is nothing in this local preview yet.",
            ),
            transport.writable
              ? h("div", { class: "row-actions" }, h("a", { class: "btn btn-primary", href: "/app/publish" }, "Publish a page"))
              : null,
            transport.mode === "live" ? quickstartBlock() : null,
          ),
        ),
      );
    } else {
      host.replaceChildren(
        h("div", { class: "count-line caps" }, `${items.length} piece${items.length === 1 ? "" : "s"} on display`),
        placardGrid(items),
      );
    }
  } catch (err) {
    if (seq !== renderSeq) return;
    host.replaceChildren(errorBlock(err));
  }
}

// ---- explore ----

async function renderExplore(view: HTMLElement, seq: number): Promise<void> {
  view.append(
    pageHead(
      "Public wing",
      ["On ", h("em", null, "view")],
      "Artifacts their owners chose to make public — each one served in a sandboxed frame.",
    ),
  );
  const host = h("div", { class: "list-host" }, skeletonGrid(4));
  view.append(host);
  try {
    const items = await transport.list("public");
    if (seq !== renderSeq) return;
    if (!items.length) {
      host.replaceChildren(
        h(
          "div",
          { class: "empty" },
          h("div", { class: "case-ill", "aria-hidden": "true" }),
          h(
            "div",
            null,
            h("h2", { class: "empty-title" }, "Nothing on public view yet."),
            h("p", { class: "lede" }, "When someone publishes a piece with public visibility, it hangs here."),
            h("div", { class: "row-actions" }, h("a", { class: "btn btn-ghost", href: "/app/" }, "Back to the collection")),
          ),
        ),
      );
    } else {
      host.replaceChildren(
        h("div", { class: "count-line caps" }, `${items.length} on view`),
        placardGrid(items),
      );
    }
  } catch (err) {
    if (seq !== renderSeq) return;
    host.replaceChildren(errorBlock(err));
  }
}

// ---- publish ----

const SAMPLE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hello from vitrine</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:Georgia,serif;color:#1c1a16;
    background:radial-gradient(80% 70% at 80% 0%,#f3d2b3,transparent 60%),radial-gradient(70% 60% at 0% 100%,#d8e0c8,transparent 60%),#f1ece1}
  main{text-align:center;padding:2rem}
  h1{font-weight:400;font-style:italic;font-size:clamp(2.4rem,8vw,4.5rem);line-height:1;margin:0 0 .4rem;letter-spacing:-.02em}
  p{color:#6d6558;font-family:ui-monospace,monospace;font-size:12px;letter-spacing:.12em;text-transform:uppercase}
  b{color:#9b3317;font-weight:400}
</style>
</head>
<body>
<main><h1>Hello from <b>vitrine.</b></h1><p>published from the browser</p></main>
</body>
</html>`;

function renderPublish(view: HTMLElement): void {
  if (!transport.writable) {
    view.append(
      noticeBlock(
        "Read-only demo",
        "Publishing is off here",
        "This demo is a local exhibition: the sample collection stays local to this browser and publishing is disabled. Run your own vitrine server to publish a page.",
        [
          ["Explore instead", "/app/explore"],
          ["Self-host", "https://github.com/phall1/vitrine"],
        ],
      ),
    );
    return;
  }
  if (transport.mode === "live" && !me) {
    view.append(
      noticeBlock(
        "Sign in required",
        "Publishing needs a key",
        "Writes always need authentication. Sign in with a vitrine token, or publish from an agent with the CLI, MCP or HTTP API.",
        [
          ["Sign in", "/app/login"],
          ["Explore instead", "/app/explore"],
        ],
      ),
    );
    return;
  }
  view.append(
    pageHead(
      "New piece",
      ["Publish a ", h("em", null, "page")],
      "Drop in a self-contained HTML document. vitrine stores it as an immutable version, runs it in a sandboxed frame, and hands back a shareable link.",
    ),
  );

  const errorBox = h("p", { class: "form-error", role: "alert", hidden: true });
  const titleInput = h("input", {
    type: "text",
    id: "pub-title",
    name: "title",
    placeholder: "Tide Chart",
    maxlength: "120",
    required: true,
    autocomplete: "off",
  });
  const iconSelect = h(
    "select",
    { id: "pub-icon", name: "icon" },
    ICONS.map((icon) => h("option", { value: icon }, icon)),
  );
  const labelInput = h("input", {
    type: "text",
    id: "pub-label",
    name: "label",
    placeholder: "first draft",
    maxlength: "80",
    autocomplete: "off",
  });
  const htmlArea = h("textarea", {
    id: "pub-html",
    name: "html",
    class: "code-area",
    rows: "12",
    placeholder: "<!doctype html>…",
    spellcheck: "false",
    required: true,
  });
  const visInputs: HTMLInputElement[] = [];
  const visCards = VISIBILITIES.map(({ value, hint }) => {
    const input = h("input", {
      type: "radio",
      name: "visibility",
      value,
      checked: value === "private",
    });
    visInputs.push(input);
    return h("label", { class: "vis-card" }, input, h("span", { class: "vis-text" }, h("b", null, value), h("small", null, hint)));
  });

  const fileInput = h("input", {
    type: "file",
    id: "pub-file",
    accept: ".html,.htm,text/html",
    class: "visually-hidden",
  });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    htmlArea.value = await file.text();
    if (!titleInput.value.trim()) titleInput.value = file.name.replace(/\.html?$/i, "");
    fileInput.value = "";
  });

  const submit = h("button", { type: "submit", class: "btn btn-primary btn-lg" }, "Publish to collection", h("span", { "aria-hidden": "true" }, " →"));

  const form = h(
    "form",
    { class: "publish-form", novalidate: true },
    errorBox,
    h(
      "div",
      { class: "form-grid" },
      h("label", { class: "field", for: "pub-title" }, h("span", { class: "field-label" }, "Title"), titleInput),
      h("label", { class: "field field-narrow", for: "pub-icon" }, h("span", { class: "field-label" }, "Icon"), iconSelect),
      h("label", { class: "field", for: "pub-label" }, h("span", { class: "field-label" }, "Version label "), labelInput),
    ),
    h(
      "fieldset",
      { class: "vis-field" },
      h("legend", { class: "field-label" }, "Visibility"),
      h("div", { class: "vis-row" }, visCards),
    ),
    h(
      "div",
      { class: "field" },
      h(
        "div",
        { class: "html-head" },
        h("label", { class: "field-label", for: "pub-html" }, "HTML", h("span", { class: "muted" }, " (index.html)")),
        h(
          "div",
          { class: "html-tools" },
          h("button", {
            type: "button",
            class: "text-btn",
            on: { click: () => { if (!htmlArea.value.trim() || confirm("Replace the editor contents with the sample page?")) htmlArea.value = SAMPLE_HTML; } },
          }, "Use sample"),
          h("label", { for: "pub-file", class: "text-btn" }, "Load file…"),
          fileInput,
        ),
      ),
      htmlArea,
    ),
    h(
      "div",
      { class: "form-foot" },
      submit,
      h(
        "p",
        { class: "form-note" },
        transport.mode === "demo"
          ? "Demo mode — the page is saved in this browser only (localStorage). Self-host vitrine to publish for real."
          : "New pieces start private unless you choose otherwise. Toggle visibility any time from the viewer.",
      ),
    ),
  );

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    const title = titleInput.value.trim();
    const html = htmlArea.value.trim();
    if (!title) return showFormError(errorBox, "Give the piece a title.", titleInput);
    if (!html) return showFormError(errorBox, "Paste some HTML or load an .html file.", htmlArea);
    const visibility = (visInputs.find((i) => i.checked)?.value ?? "private") as Visibility;
    const input: PublishInput = {
      title,
      icon: iconSelect.value,
      visibility,
      label: labelInput.value.trim() || undefined,
      html: htmlArea.value,
    };
    submit.disabled = true;
    submit.textContent = "Publishing…";
    try {
      const { id } = await transport.publish(input);
      navigate(`/app/v/${id}`);
    } catch (err) {
      submit.disabled = false;
      submit.replaceChildren("Publish to collection", h("span", { "aria-hidden": "true" }, " →"));
      const msg = err instanceof Error ? err.message : "Publish failed.";
      showFormError(errorBox, msg);
    }
  });

  view.append(form);
}

function showFormError(box: HTMLElement, message: string, focusEl?: HTMLElement): void {
  box.textContent = message;
  box.hidden = false;
  box.scrollIntoView({ block: "nearest", behavior: "smooth" });
  focusEl?.focus({ preventScroll: true });
}

// ---- login ----

function renderLogin(view: HTMLElement): void {
  if (transport.mode === "demo") {
    view.append(
      h(
        "section",
        { class: "login-card" },
        h("p", { class: "caps eyebrow" }, "Demo mode"),
        h(
          "h1",
          { class: "room-title" },
          transport.writable ? ["You're already ", h("em", null, "in.")] : ["Nothing to ", h("em", null, "sign in to.")],
        ),
        h(
          "p",
          { class: "lede" },
          transport.writable
            ? "This copy of vitrine is running entirely in your browser: there is no server to sign in to, and everything you publish is kept in this browser's localStorage. Deploy your own server to share real artifacts."
            : "This copy of vitrine is a read-only exhibition running entirely in your browser: there is no server to sign in to, and the sample collection is local to this browser. Deploy your own server to publish real artifacts.",
        ),
        h(
          "div",
          { class: "row-actions" },
          h("a", { class: "btn btn-primary", href: "/app/" }, "Open the collection"),
          transport.writable ? h("a", { class: "btn btn-ghost", href: "/app/publish" }, "Publish a page") : null,
          h("a", { class: "btn btn-ghost", href: "https://github.com/phall1/vitrine", target: "_blank", rel: "noopener" }, "Self-host ↗"),
        ),
      ),
    );
    return;
  }
  if (me) {
    view.append(
      h(
        "section",
        { class: "login-card" },
        h("p", { class: "caps eyebrow" }, "Signed in"),
        h("h1", { class: "room-title" }, "Welcome, ", h("em", null, me.principal + ".")),
        h(
          "p",
          { class: "lede" },
          me.via === "tailscale" || me.via === "access" || me.via === "header"
            ? `Your identity comes from your ${
                me.via === "tailscale" ? "tailnet" : me.via === "access" ? "Cloudflare Access" : "sign-in proxy"
              } session; there is nothing to sign in to here.`
            : "This browser holds a revocable session cookie for your token.",
        ),
        h(
          "div",
          { class: "row-actions" },
          h("a", { class: "btn btn-primary", href: "/app/" }, "Open the collection"),
          transport.mode === "live" ? h("a", { class: "btn btn-ghost", href: "/connect" }, "Connected agents") : null,
          me.via === "cookie" || me.via === "tailscale" || me.via === "access" || me.via === "header"
            ? h("button", { type: "button", class: "btn btn-ghost", on: { click: () => transport.logout() } }, "Sign out")
            : null,
        ),
      ),
    );
    return;
  }
  const errored = new URLSearchParams(location.search).get("error") === "1";
  const form = h(
    "form",
    { class: "login-form", method: "post", action: "/login" },
    h("input", {
      type: "password",
      name: "token",
      placeholder: "vt_…",
      autocomplete: "off",
      required: true,
      autofocus: true,
      "aria-label": "vitrine token",
    }),
    h("button", { type: "submit", class: "btn btn-primary" }, "Sign in"),
  );
  view.append(
    h(
      "section",
      { class: "login-card" },
      h("p", { class: "caps eyebrow" }, "Humans"),
      h("h1", { class: "room-title" }, "Sign ", h("em", null, "in")),
      h(
        "p",
        { class: "lede" },
        "Paste a vitrine token (vt_…). It is exchanged for an HttpOnly session cookie on this origin; the token itself is never stored in the browser. Create one with ",
        h("code", null, "vitrine token create <name>"),
        ". On a tailnet install you are signed in automatically.",
      ),
      errored ? h("p", { class: "form-error", role: "alert" }, "That token was not accepted.") : null,
      form,
      h(
        "p",
        { class: "form-note" },
        "Agents use bearer tokens directly against ",
        h("code", null, "/api/v1"),
        " and ",
        h("code", null, "/mcp"),
        " — no browser session needed.",
      ),
    ),
  );
}

// ---- viewer ----

function viewerPlateTop(id: string, title: string, meta: string): HTMLElement {
  return h(
    "div",
    { class: "plate-left" },
    h("a", { class: "plate-brand", href: "/app/", "aria-label": "Back to the collection" }, brandMark("brand-mark plate-mark")),
    h("div", { class: "plate-titles" }, h("p", { class: "caps place-no" }, meta), h("h1", { class: "plate-title" }, title)),
  );
}

function viewerLoading(): HTMLElement {
  return h(
    "div",
    { class: "viewer-shell" },
    h(
      "header",
      { class: "plate" },
      h(
        "div",
        { class: "plate-left" },
        h("a", { class: "plate-brand", href: "/app/", "aria-label": "Back to the collection" }, brandMark("brand-mark plate-mark")),
        h("div", { class: "plate-titles" }, h("div", { class: "skeleton-line short" }), h("div", { class: "skeleton-line title" })),
      ),
    ),
    h("div", { class: "stage" }, h("div", { class: "glass glass-loading" }, h("div", { class: "loader" }))),
  );
}

function viewerError(err: unknown): HTMLElement {
  const status = err instanceof ApiError && err.status ? err.status : 500;
  const notFound = status === 404;
  const message = err instanceof Error ? err.message : "Something went wrong.";
  return h(
    "div",
    { class: "viewer-shell viewer-shell-error" },
    h(
      "header",
      { class: "plate" },
      h(
        "div",
        { class: "plate-left" },
        h("a", { class: "plate-brand", href: "/app/", "aria-label": "Back to the collection" }, brandMark("brand-mark plate-mark")),
        h("div", { class: "plate-titles" }, h("p", { class: "caps place-no" }, "vitrine"), h("h1", { class: "plate-title" }, "Not on display")),
      ),
    ),
    h(
      "section",
      { class: "notice viewer-notice" },
      h("p", { class: "caps eyebrow" }, String(status)),
      h("h2", { class: "room-title" }, notFound ? "This case is empty." : "The glass fogged over."),
      h("p", { class: "lede" }, notFound ? `${message} It may be private, deleted, or the link may be wrong.` : message),
      h(
        "div",
        { class: "row-actions" },
        h("a", { class: "btn btn-primary", href: "/app/" }, "Back to the collection"),
        h("a", { class: "btn btn-ghost", href: "/app/explore" }, "Explore"),
      ),
    ),
  );
}

async function renderViewer(route: Extract<Route, { name: "viewer" }>, seq: number): Promise<void> {
  root.replaceChildren(viewerLoading());
  document.title = "Loading · vitrine";
  try {
    const data = await transport.viewer(route.id, route.version);
    if (seq !== renderSeq) return;
    document.title = `${data.artifact.title} · vitrine`;
    root.replaceChildren(viewerPage(data));
  } catch (err) {
    if (seq !== renderSeq) return;
    document.title = "Not on display · vitrine";
    root.replaceChildren(viewerError(err));
  }
}

function viewerPage(data: ViewerData): HTMLElement {
  const { artifact, version, versions, viewer } = data;
  const live = artifact.live_version;

  // version picker
  const versionSelect = h(
    "select",
    { class: "plate-select", "aria-label": "Version", title: "Version" },
    versions.map((v) =>
      h(
        "option",
        { value: v.id, selected: v.id === version.id },
        `${v.id === live ? "● live — " : ""}${v.label || v.id.slice(0, 12)} · ${ago(v.created_at)}`,
      ),
    ),
  );
  versionSelect.value = version.id;
  versionSelect.addEventListener("change", () => {
    const next = versionSelect.value;
    navigate(`/app/v/${encodeURIComponent(artifact.id)}${next === live ? "" : `?version=${encodeURIComponent(next)}`}`);
  });

  // visibility (owners, writable surfaces) or static pill
  let visControl: HTMLElement;
  if (viewer.isOwner && transport.writable) {
    const visSelect = h(
      "select",
      { class: "plate-select", "aria-label": "Visibility", title: "Visibility" },
      VISIBILITIES.map(({ value }) => h("option", { value, selected: value === artifact.visibility }, value)),
    );
    visSelect.value = artifact.visibility;
    visSelect.addEventListener("change", async () => {
      const next = visSelect.value as Visibility;
      visSelect.disabled = true;
      try {
        await transport.patch(artifact.id, { visibility: next });
        renderRoute();
      } catch (err) {
        visSelect.disabled = false;
        visSelect.value = artifact.visibility;
        alert(`Could not change visibility: ${err instanceof Error ? err.message : err}`);
      }
    });
    visControl = h("span", { class: "select-wrap vis-wrap" }, h("span", { class: "select-label caps" }, "visibility"), visSelect);
  } else {
    visControl = h("span", { class: `pill ${artifact.visibility}` }, artifact.visibility);
  }

  // copy link
  const copyBtn = h("button", { type: "button", class: "btn btn-ghost btn-small", title: data.urls.viewer }, "copy link");
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(data.urls.viewer);
      copyBtn.textContent = "copied ✓";
    } catch {
      copyBtn.textContent = data.urls.viewer;
    }
    setTimeout(() => (copyBtn.textContent = "copy link"), 1500);
  });

  const rawLink = h("a", { class: "btn btn-ghost btn-small", href: data.urls.raw || data.src, target: "_blank", rel: "noopener noreferrer", title: "Open the artifact directly" }, "open raw ↗");

  const plate = h(
    "header",
    { class: "plate" },
    viewerPlateTop(artifact.id, artifact.title, `${catNo(artifact.id)} · ${artifact.icon} · ${artifact.owner}`),
    h(
      "div",
      { class: "plate-ctl" },
      h("span", { class: "select-wrap ver-wrap" }, h("span", { class: "select-label caps" }, "version"), versionSelect),
      visControl,
      copyBtn,
      rawLink,
    ),
  );

  const glass = h("div", { class: "glass", id: "glass" }, h("span", { class: "glass-shine", "aria-hidden": "true" }));
  const stage = h("div", { class: "stage" }, glass);
  const privacy = viewer.id
    ? h("p", { class: "privacy mono" }, h("span", { class: "privacy-dot", "aria-hidden": "true" }), `this artifact can see your identity: ${viewer.id}`)
    : h(
        "p",
        { class: "privacy mono" },
        h("span", { class: "privacy-dot", "aria-hidden": "true" }),
        transport.mode === "demo" ? "demo mode · static preview · sandboxed frame" : "sandboxed frame · opaque origin · no cookies",
      );

  const shell = h("div", { class: "viewer-shell" }, plate, stage, privacy);
  // Mount the iframe after the glass is in the document so load events and sizing behave.
  queueMicrotask(() => mountViewerFrame(glass, data, transport.mode));
  return shell;
}

// ---- boot + link interception ----

document.addEventListener("click", (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = (event.target as Element | null)?.closest?.("a");
  if (!anchor) return;
  const href = anchor.getAttribute("href");
  if (!href || !href.startsWith("/") || href.startsWith("//")) return;
  if (anchor.target === "_blank" || anchor.hasAttribute("download")) return;
  const url = new URL(href, location.origin);
  if (url.origin !== location.origin) return;
  const path = url.pathname;
  const appLike = path === "/app" || path.startsWith("/app/") || path === "/explore" || path === "/login" || path === "/publish" || path.startsWith("/v/");
  if (!appLike) return;
  if (url.pathname + url.search === location.pathname + location.search) {
    event.preventDefault();
    return;
  }
  event.preventDefault();
  navigate(url.pathname + url.search);
  window.scrollTo(0, 0);
});

window.addEventListener("popstate", () => renderRoute());

async function boot(): Promise<void> {
  transport = await createTransport();
  me = await transport.whoami();
  renderRoute();
}

boot().catch((err) => {
  console.error(err);
  root.replaceChildren(
    h(
      "div",
      { class: "viewer-shell viewer-shell-error" },
      noticeBlock("Error", "vitrine could not start", err instanceof Error ? err.message : String(err), [
        ["Reload", location.pathname + location.search],
      ]),
    ),
  );
});
