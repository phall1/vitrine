import { MIGRATIONS } from "./generated/assets";
import type { Env } from "./env";
import { b64urlEncode } from "./util";

// Only settled results are cached at module level. An in-flight promise must never be shared
// across requests: workerd ties I/O to the request that started it, so if that request ends
// early every later request awaiting the same promise fails until the isolate restarts.
// Migrations are idempotent, so concurrent first requests may each run them safely.
let migrated = false;

/** Applies any missing migrations once per isolate. Uses wrangler's d1_migrations table. */
export async function ensureMigrated(db: D1Database): Promise<void> {
  if (migrated) return;
  await runMigrations(db);
  migrated = true;
}

function splitSql(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function runMigrations(db: D1Database): Promise<void> {
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    )
    .run();
  const { results } = await db
    .prepare("SELECT name FROM d1_migrations")
    .all<{ name: string }>();
  const applied = new Set(results.map((r) => r.name));
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    const stmts = splitSql(m.sql).map((s) => db.prepare(s));
    stmts.push(
      db
        .prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)")
        .bind(m.name),
    );
    await db.batch(stmts);
  }
}

let signingKey: CryptoKey | null = null;

/** HMAC key for signed content URLs: SIGNING_KEY if set, else a random key persisted in settings. */
export async function getSigningKey(env: Env): Promise<CryptoKey> {
  if (signingKey) return signingKey;
  signingKey = await loadSigningKey(env);
  return signingKey;
}

async function loadSigningKey(env: Env): Promise<CryptoKey> {
  let raw = env.SIGNING_KEY;
  if (!raw) {
    const fresh = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare(
      "INSERT OR IGNORE INTO settings (key, value) VALUES ('signing_key', ?)",
    )
      .bind(fresh)
      .run();
    const row = await env.DB.prepare(
      "SELECT value FROM settings WHERE key = 'signing_key'",
    ).first<{ value: string }>();
    raw = row!.value;
  }
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(raw),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
