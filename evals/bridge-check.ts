// Usage: bun bridge-check.ts <viewer-url /v/<id>>
// Loads the viewer page, waits for the sandboxed artifact frame, and reports
// window.vitrine.viewer plus a shared-scope round trip from inside the frame.
import { chromium } from "playwright";
const [url] = process.argv.slice(2);
if (!url) { console.error("usage: bridge-check.ts <viewer-url>"); process.exit(2); }
const browser = await chromium.launch();
const page = await browser.newPage({ ignoreHTTPSErrors: true });
const errors: string[] = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(url, { waitUntil: "networkidle" });
const frame = page.frames().find((f) => f !== page.mainFrame());
if (!frame) { console.log(JSON.stringify({ ok: false, error: "no artifact frame" })); process.exit(1); }
const result = await frame.evaluate(async () => {
  const v = (window as any).vitrine;
  if (!v) return { error: "no window.vitrine" };
  await v.ready;
  const key = `__bridge_check_${Date.now()}`;
  let roundTrip: unknown = null;
  if (v.viewer?.canWrite) {
    await v.storage.set(key, 1);
    roundTrip = await v.storage.get(key);
    await v.storage.delete(key);
  }
  return { viewer: v.viewer, roundTrip };
});
await browser.close();
const ok = !("error" in result) && errors.length === 0 && (!result.viewer?.canWrite || result.roundTrip === 1);
console.log(JSON.stringify({ url, ...result, errors, ok }, null, 2));
process.exit(ok ? 0 : 1);
