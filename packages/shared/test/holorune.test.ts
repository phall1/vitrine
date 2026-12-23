import { expect, test } from "bun:test";
import { isHoloruneWorld } from "../src/holorune";

const bytes = (s: string) => new TextEncoder().encode(s);

test("a world is known by its format, first or last, without reading the middle", () => {
  const body = `"world":{"entities":{"a":"${"x".repeat(5000)}"}}`;
  for (const yes of [`{"format":"holorune.world/1",${body}}`, `{ ${body},\n "format": "holorune.world/1"\n}\n`]) {
    expect(isHoloruneWorld(yes)).toBe(true);
    expect(isHoloruneWorld(bytes(yes))).toBe(true);
  }
  for (const no of ["", "{}", '{"format":"holorune.world/2"}', '<p>"format":"holorune.world/1"</p>', String.raw`{"note":"\"format\":\"holorune.world/1\""}`]) {
    expect(isHoloruneWorld(no)).toBe(false);
    expect(isHoloruneWorld(bytes(no))).toBe(false);
  }
});
