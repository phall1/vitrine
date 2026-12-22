// The default title of an artifact: its page's <title>. Pages are untrusted and up to 32 MiB, so only the
// start is read, in linear time.
import { LIMITS } from "./util";

const HEAD_BYTES = 64 * 1024;
const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", middot: "\u00b7", copy: "\u00a9",
};

function decodeEntity(whole: string, name: string): string {
  if (!name.startsWith("#")) return NAMED[name] ?? whole;
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
}

/** The text of the page's <title>, cut to the title limit; undefined when it has none. An SVG's <title> doesn't count. */
export function htmlTitle(page: Uint8Array | undefined): string | undefined {
  if (!page) return undefined;
  const head = new TextDecoder().decode(page.subarray(0, HEAD_BYTES)).split(/<(?:body|svg)[\s>]/i, 1)[0]!;
  const open = /<title(?:\s[^<>]*)?>/i.exec(head);
  if (!open) return undefined;
  const rest = head.slice(open.index + open[0].length);
  const end = rest.search(/<\/title/i);
  if (end < 0) return undefined;
  const text = rest.slice(0, end).replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, decodeEntity);
  return text.replace(/\s+/g, " ").trim().slice(0, LIMITS.maxTitleLength) || undefined;
}
