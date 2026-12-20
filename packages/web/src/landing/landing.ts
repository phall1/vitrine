// Landing / install page interactions: tabs, copy buttons, live preview chips, subtle reveal + tilt.
// No framework, no inline scripts — served under a strict CSP.

const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---- install tabs ----
const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
const panels = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls") ?? "")!);

function selectTab(index: number, focus = false) {
  tabs.forEach((tab, i) => {
    const active = i === index;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    if (panels[i]) panels[i].hidden = !active;
  });
  if (focus) tabs[index]?.focus();
}

tabs.forEach((tab, i) => {
  tab.addEventListener("click", () => selectTab(i));
  tab.addEventListener("keydown", (event) => {
    const keys: Record<string, number> = {
      ArrowRight: (i + 1) % tabs.length,
      ArrowLeft: (i - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    const next = keys[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectTab(next, true);
  });
});
if (tabs.length) selectTab(Math.max(0, tabs.findIndex((t) => t.getAttribute("aria-selected") === "true")));

// ---- copy buttons ----
function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    try {
      document.execCommand("copy") ? resolve() : reject(new Error("copy failed"));
    } catch (err) {
      reject(err);
    } finally {
      area.remove();
    }
  });
}

for (const button of document.querySelectorAll<HTMLButtonElement>("button.copy")) {
  button.addEventListener("click", async () => {
    const row = button.closest(".row");
    const code = row?.querySelector<HTMLElement>(".row-code");
    if (!code) return;
    const label = button.getAttribute("aria-label") ?? "Copy";
    try {
      await copyText((code.textContent ?? "").trim());
    } catch {
      // still show feedback; clipboard may be restricted in embedded contexts
    }
    button.classList.add("done");
    button.setAttribute("aria-label", "Copied");
    setTimeout(() => {
      button.classList.remove("done");
      button.setAttribute("aria-label", label);
    }, 1500);
  });
}

// ---- hero preview case ----
const frame = document.getElementById("case-frame") as HTMLIFrameElement | null;
const caseNo = document.getElementById("case-no");
const caseTitle = document.getElementById("case-title");
const caseMeta = document.getElementById("case-meta");
const chips = [...document.querySelectorAll<HTMLButtonElement>(".chip")];

function showFrameLoaded() {
  frame?.classList.add("loaded");
}
if (frame) {
  if (frame.contentDocument?.readyState === "complete") showFrameLoaded();
  frame.addEventListener("load", showFrameLoaded);
}

for (const chip of chips) {
  chip.addEventListener("click", () => {
    if (chip.getAttribute("aria-pressed") === "true") return;
    for (const other of chips) other.setAttribute("aria-pressed", String(other === chip));
    const { src, no, title, meta } = chip.dataset;
    const glass = frame?.parentElement;
    if (!frame || !src) return;
    frame.classList.remove("loaded");
    frame.title = `Artifact preview: ${title ?? "artifact"}`;
    frame.src = src;
    if (caseNo && no) caseNo.textContent = no;
    if (caseTitle && title) caseTitle.textContent = title;
    if (caseMeta && meta) caseMeta.textContent = meta;
    glass?.animate(
      [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0.55, transform: "scale(.992)" },
        { opacity: 1, transform: "scale(1)" },
      ],
      { duration: reduceMotion ? 1 : 420, easing: "cubic-bezier(.3,.7,.3,1)" },
    );
  });
}

// ---- gentle reveal for sections ----
const revealables = [
  ...document.querySelectorAll<HTMLElement>(
    ".section-head, .install-box, .feature, .step, .cta-band > *, .site-footer > *",
  ),
];
if (!reduceMotion && "IntersectionObserver" in window && revealables.length) {
  revealables.forEach((el, i) => {
    el.classList.add("reveal");
    el.style.setProperty("--reveal-delay", `${Math.min(i % 6, 5) * 45}ms`);
  });
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("in");
        observer.unobserve(entry.target);
      }
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.08 },
  );
  revealables.forEach((el) => observer.observe(el));
}

// ---- soft pointer tilt on the display case ----
const stage = document.querySelector<HTMLElement>(".hero-stage");
const caseEl = document.querySelector<HTMLElement>(".case");
if (stage && caseEl && !reduceMotion && matchMedia("(pointer: fine)").matches) {
  let frameId = 0;
  let target = { x: 0, y: 0 };
  let current = { x: 0, y: 0 };
  const tick = () => {
    current.x += (target.x - current.x) * 0.12;
    current.y += (target.y - current.y) * 0.12;
    caseEl.style.transform = `perspective(1200px) rotateX(${(-current.y * 3.4).toFixed(3)}deg) rotateY(${(current.x * 4.2).toFixed(3)}deg)`;
    if (Math.abs(target.x - current.x) > 0.001 || Math.abs(target.y - current.y) > 0.001) {
      frameId = requestAnimationFrame(tick);
    } else {
      frameId = 0;
    }
  };
  const kick = () => {
    if (!frameId) frameId = requestAnimationFrame(tick);
  };
  stage.addEventListener("pointermove", (event) => {
    const rect = stage.getBoundingClientRect();
    target = {
      x: Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1)),
      y: Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1)),
    };
    kick();
  });
  stage.addEventListener("pointerleave", () => {
    target = { x: 0, y: 0 };
    kick();
  });
}
