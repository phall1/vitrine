// Starts real workerd instances (Miniflare + local D1/R2, see scripts/worker.ts) for end-to-end tests.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWorker } from "../scripts/worker.ts";

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

export interface Server {
  url: string;
  port: number;
  stop(): Promise<void>;
}

/** Every server started by this process, so a failing setup can still stop them all. */
export const started: Server[] = [];

export async function startServer(vars: Record<string, string>, port?: number): Promise<Server> {
  port ??= await freePort();
  const tmp = mkdtempSync(join(tmpdir(), "vitrine-e2e-"));
  let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
  const stop = async () => {
    await worker?.mf.dispose();
    rmSync(tmp, { recursive: true, force: true });
  };
  try {
    worker = await startWorker({ port, persist: join(tmp, "state"), buildDir: join(tmp, "build"), vars });
  } catch (e) {
    await stop();
    throw e;
  }
  const server = { url: `http://127.0.0.1:${port}`, port, stop };
  started.push(server);
  return server;
}
