import { MIGRATIONS } from "./generated/assets";
import type { Env } from "./env";
import { b64urlEncode } from "./util";

let migrated: Promise<void> | null = null;

/** Applies any missing migrations once per isolate. Uses wrangler's d1_migrations table. */
export function ensureMigrated(db: D1Database): Promise<void> {
  migrated ??= runMigrations(db).catch((err) => {
    migrated = null;
    throw err;
  });
  return migrated;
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
  const { results } = await db.prepare("SELECT name FROM d1_migrations").all<{ name: string }>();
  const applied = new Set(results.map((r) => r.name));
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    const stmts = splitSql(m.sql).map((s) => db.prepare(s));
    stmts.push(db.prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)").bind(m.name));
    await db.batch(stmts);
  }
}

let signingKey: Promise<CryptoKey> | null = null;

/** HMAC key for signed content URLs: SIGNING_KEY if set, else a random key persisted in settings. */
export function getSigningKey(env: Env): Promise<CryptoKey> {
  signingKey ??= (async () => {
    let raw = env.SIGNING_KEY;
    if (!raw) {
      const fresh = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
      await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('signing_key', ?)").bind(fresh).run();
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'signing_key'").first<{ value: string }>();
      raw = row!.value;
    }
    return crypto.subtle.importKey("raw", new TextEncoder().encode(raw), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
  })().catch((err) => {
    signingKey = null;
    throw err;
  });
  return signingKey;
}
