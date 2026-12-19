// Runs the full CLI flow against a real vitrine server.
//   VITRINE_TEST_URL=http://localhost:8787 VITRINE_TEST_TOKEN=vt_... bun test test/e2e.test.ts
// Set VITRINE_TEST_NODE=1 to exercise the built dist/vitrine.js under node instead of bun.
import { describe, test } from "bun:test";
import { processRunner } from "./helpers";
import { fullFlow } from "./flow";

const url = process.env.VITRINE_TEST_URL;
const token = process.env.VITRINE_TEST_TOKEN ?? "";

describe.skipIf(!url)("e2e against real server ($VITRINE_TEST_URL)", () => {
  test("full flow", async () => {
    await fullFlow(processRunner({ VITRINE_URL: url!, VITRINE_TOKEN: token }), (s) => console.log(s));
  }, 120_000);
});
