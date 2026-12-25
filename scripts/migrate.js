/**
 * Migration runner.
 *
 * Connects as the schema OWNER (DATABASE_MIGRATION_URL), not as the application role.
 * The application role deliberately lacks DDL rights and lacks UPDATE/DELETE on
 * audit_event; if migrations ran as that role the immutability guarantee would be
 * decorative.
 *
 * Plain JavaScript so it runs under `node` with no build step — a deployment should not
 * need a TypeScript toolchain present to migrate a database.
 *
 * `--check` applies nothing. It fails when the database lacks a migration this code comes
 * with, and the application role is enough for it. `vercel.json` runs it before every build,
 * so a release whose migration was forgotten never replaces the version online.
 */

import { readFileSync } from 'node:fs';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

const checkOnly = process.argv.includes('--check');

const url = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL;

if (!url) {
  console.error('[migrate] DATABASE_MIGRATION_URL is not set.');
  process.exit(1);
}

const sslMode = process.env.DATABASE_SSL ?? 'verify';

if (sslMode === 'disable' && process.env.NODE_ENV === 'production') {
  console.error('[migrate] DATABASE_SSL=disable is not permitted in production.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: url,
  ssl:
    sslMode === 'disable'
      ? false
      : {
          rejectUnauthorized: true,
          ...(process.env.DATABASE_CA_CERT ? { ca: process.env.DATABASE_CA_CERT } : {}),
        },
  max: 1,
  // Migrations legitimately take longer than a request. The client-side cap is removed;
  // lock_timeout below is what protects a live database.
  statement_timeout: 0,
});

try {
  if (!checkOnly) {
    const client = await pool.connect();

    /**
     * Never queue behind a long-running transaction holding a conflicting lock. Waiting
     * on an ACCESS EXCLUSIVE lock behind an open transaction blocks every query on the
     * table — a migration should fail fast and be retried, not take the clinic down.
     */
    await client.query("SET lock_timeout = '10s'");
    client.release();

    console.log('[migrate] applying migrations…');
    await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  }

  /*
   * Checked after applying too. Drizzle compares dates with the newest migration only, so
   * one that was merged late, with an older date, would be skipped without a word.
   */
  const { entries } = JSON.parse(readFileSync('./drizzle/meta/_journal.json', 'utf8'));
  const { rows } = await pool.query(
    'SELECT created_at FROM drizzle.__drizzle_migrations',
  );
  const applied = new Set(rows.map((row) => row.created_at));
  const missing = entries.filter((entry) => !applied.has(String(entry.when)));

  if (missing.length > 0) {
    throw new Error(`the database lacks ${missing.map((entry) => entry.tag).join(', ')}`);
  }

  console.log('[migrate] done, the database has every migration.');
  process.exitCode = 0;
} catch (error) {
  // Message only. A pg error can carry parameter values in its detail fields, and in
  // this application those parameters are patient data. A refused connection can have an
  // empty message, and then its code says it.
  console.error(
    '[migrate] failed:',
    error instanceof Error ? error.message || error.code : error,
  );
  if (checkOnly) {
    console.error(
      '[migrate] RELEASE STOPPED, and the version already online stays. If the database is ' +
        'behind, run `npm run db:migrate-live`, then deploy this commit again.',
    );
  }
  process.exitCode = 1;
} finally {
  await pool.end();
}
