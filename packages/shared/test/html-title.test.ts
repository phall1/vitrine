import { describe, expect, test } from "bun:test";
import { htmlTitle } from "../src/html-title";

describe("htmlTitle", () => {
  const title = (html: string) => htmlTitle(new TextEncoder().encode(html));
  test("reads the page's own title", () => {
    expect(title("<TITLE lang=en>\n A < B &mdash; &#x27;x&#39; &bogus; </TITLE>")).toBe("A < B \u2014 'x' &bogus;");
    expect(title(`<title>${"x".repeat(5000)}</title>`)!.length).toBe(200);
    expect(htmlTitle(`<title>${"x".repeat(9)}\u{1f600}</title>`, 10)).toBe("xxxxxxxxx");
    expect(title(`<link rel="icon" href="data:image/svg+xml,<svg xmlns='x'><text>i</text></svg>"><title>Mine</title>`)).toBe("Mine");
    expect(title("<title>&#1114112;&#0;</title>")).toBe("&#1114112;&#0;");
    for (const none of ["<h1>x</h1>", "<title> </title>", "<title>open", "<titles>x</titles>", "<body><svg><title>Close icon</title></svg>", "<svg><title>Icon</title></svg>"]) {
      expect(title(none)).toBeUndefined();
    }
  });
  test("stays fast on a page built to be slow", () => {
    const start = performance.now();
    for (const part of ["<title", "<title ", "<title>", "<title></titl", "&#"]) title(part.repeat(2_000_000 / part.length));
    expect(performance.now() - start).toBeLessThan(500);
  });
});
