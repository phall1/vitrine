// Validates a built front-end tree against the vitrine front-end contract.
//   bun verify.ts [dir]     (default: VITRINE_WEB_DIST or packages/web/dist)
import { DIST_DIR, frontendDistOverride } from "./build.ts";
import { listFiles, validateFrontendDir } from "./contract.ts";

const dir = process.argv[2] ?? frontendDistOverride() ?? DIST_DIR;
const errors = validateFrontendDir(dir);
if (errors.length) {
  for (const e of errors) console.error(`frontend: ${e}`);
  process.exit(1);
}
const files = listFiles(dir);
console.log(`frontend ok: ${dir} (${files.length} files)`);
