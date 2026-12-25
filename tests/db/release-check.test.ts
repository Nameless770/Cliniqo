import { exec } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

import { afterAll, describe, expect, it } from 'vitest';

import { appPool, closePools, ownerPool } from '../helpers/db';

/**
 * A release never replaces the version online while the database lacks its migrations.
 *
 * Runs the command Vercel builds with, taken from `vercel.json`, as the role the site has.
 * Only the build itself is left out.
 */
describe('the check before a release', () => {
  const { buildCommand } = JSON.parse(readFileSync('vercel.json', 'utf8')) as {
    buildCommand: string;
  };
  const publish = (url = appPool.options.connectionString) =>
    promisify(exec)(buildCommand.replace('npm run build', 'echo built'), {
      env: {
        ...process.env,
        DATABASE_MIGRATION_URL: undefined,
        DATABASE_URL: url,
        DATABASE_SSL: 'disable',
      },
    });

  afterAll(closePools);

  it('stops it while a migration is missing, and passes it once there', async () => {
    const forgotten = await ownerPool.query(
      `DELETE FROM drizzle.__drizzle_migrations
        WHERE created_at = (SELECT max(created_at) FROM drizzle.__drizzle_migrations)
        RETURNING hash, created_at`,
    );
    await expect(publish()).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringMatching(/the database lacks \d{4}_\w+\r?\n.*RELEASE STOPPED/),
    });

    const { hash, created_at } = forgotten.rows[0];
    await ownerPool.query(
      'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
      [hash, created_at],
    );
    await expect(publish()).resolves.toMatchObject({
      stdout: expect.stringMatching(/every migration[^]*built/),
    });
  });

  it('stops it when the database does not answer', async () => {
    await expect(publish('postgres://x:x@127.0.0.1:1/x')).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringContaining('RELEASE STOPPED'),
    });
  });

  it('lets the site read the list of migrations, and never change it', async () => {
    const list = await appPool.query('SELECT 1 FROM drizzle.__drizzle_migrations');
    expect(list.rowCount).toBeGreaterThan(0);

    for (const sql of [
      'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($$x$$, 1)',
      'UPDATE drizzle.__drizzle_migrations SET created_at = 1',
      'DELETE FROM drizzle.__drizzle_migrations',
      'CREATE TABLE drizzle.probe (id int)',
    ]) {
      await expect(appPool.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    }
  });
});
