#!/usr/bin/env node
/**
 * Deploy-time database migrator (node-postgres, `pg`).
 *
 * Runs during `npm run build` — on every Vercel deploy — applying pending files
 * in ../migrations to DATABASE_URL. Each file is applied in one transaction and
 * recorded (with its sha256) in a `_migrations` table, so it runs once and is
 * safe to re-run. Modifying an already-applied file is rejected with an error
 * (tamper/drift guard, parity with src/lib/db.ts) — add a NEW migration instead.
 *
 * No DATABASE_URL (local / preview builds) -> skip; the PGLite fallback applies
 * the same files at startup instead (see src/lib/db.ts).
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";

/** sha256 hex of a migration file — recorded in _migrations.checksum. */
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.log(
    "[migrate] DATABASE_URL not set — skipping (the PGLite fallback migrates itself).",
  );
  process.exit(0);
}

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

async function main() {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    await client.query(
      "ALTER TABLE _migrations ADD COLUMN IF NOT EXISTS checksum TEXT",
    );
    const applied = new Map(
      (await client.query("SELECT name, checksum FROM _migrations")).rows.map(
        (r) => [r.name, r.checksum],
      ),
    );

    let files;
    try {
      files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    } catch {
      console.log("[migrate] no migrations/ directory — nothing to do.");
      return;
    }

    let count = 0;
    for (const name of files) {
      const text = await readFile(join(migrationsDir, name), "utf8");
      const checksum = sha256(text);
      const prior = applied.get(name);
      if (prior !== undefined) {
        // Tamper/drift guard: an applied migration must never change in place.
        // Rows applied before checksums existed carry NULL and are accepted.
        if (prior && prior !== checksum) {
          throw new Error(
            `migration ${name} was modified after being applied ` +
              `(recorded ${prior.slice(0, 12)}…, file ${checksum.slice(0, 12)}…). ` +
              "Restore the original file or add a NEW migration.",
          );
        }
        continue;
      }
      try {
        await client.query("BEGIN");
        // pg's simple-query protocol runs a whole multi-statement file at once.
        await client.query(text);
        await client.query("INSERT INTO _migrations (name, checksum) VALUES ($1, $2)", [
          name,
          checksum,
        ]);
        await client.query("COMMIT");
      } catch (err) {
        console.error(`[migrate] error applying ${name}`);
        try {
          await client.query("ROLLBACK");
        } catch {
          // ROLLBACK fails when the connection died — keep the original error.
        }
        throw err;
      }
      console.log(`[migrate] applied ${name}`);
      count += 1;
    }
    console.log(count ? `[migrate] done — ${count} migration(s) applied.` : "[migrate] up to date.");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[migrate] failed:", err?.message || err);
  // pg errors carry the context needed to debug a bad SQL file.
  for (const key of ["code", "detail", "hint", "position", "where"]) {
    if (err?.[key] != null) console.error(`[migrate]   ${key}: ${err[key]}`);
  }
  process.exit(1);
});
