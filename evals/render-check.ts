// Usage: bun render-check.ts <artifact-content-url> [out.png]
// Loads the raw artifact URL in headless Chromium, collects console errors,
// uncaught exceptions and failed requests, and writes a screenshot.
// Prints a JSON verdict; exits 1 if the page has errors or renders blank.
import { chromium } from "playwright";

const [url, out = "evals/out/shot.png"] = process.argv.slice(2);
if (!url) { console.error("usage: render-check.ts <url> [out.png]"); process.exit(2); }

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, ignoreHTTPSErrors: true });
const errors: string[] = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("response", (r) => { if (r.status() >= 400) errors.push(`http ${r.status()}: ${r.url()}`); });
page.on("requestfailed", (r) => errors.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));

const res = await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 });
await page.waitForTimeout(500);
const textLen = await page.evaluate(() => document.body?.innerText.trim().length ?? 0);
const elements = await page.evaluate(() => document.body?.querySelectorAll("*").length ?? 0);
await page.screenshot({ path: out, fullPage: false });
await browser.close();

const verdict = {
  url, status: res?.status(), textLen, elements, errors, screenshot: out,
  ok: (res?.ok() ?? false) && errors.length === 0 && (textLen > 0 || elements > 3),
};
console.log(JSON.stringify(verdict, null, 2));
process.exit(verdict.ok ? 0 : 1);
