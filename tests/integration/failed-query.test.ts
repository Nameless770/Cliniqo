import { inspect } from 'node:util';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { getDb, schema } from '@/db/client';
import { describeError, sqlStateOf } from '@/lib/pg-errors';

import { appPool, closePools, seedBaseline } from '../helpers/db';

/**
 * What a failed query still says once it has left the database handle.
 *
 * Next logs an error nobody catches in full, so whatever the error holds is in the log.
 * `describe-error.test.ts` shows that Drizzle's own error holds every value. This goes
 * through the application's real handle instead of the stand-in the other tests use, so a
 * Drizzle upgrade that sends queries some other way fails here.
 */
describe('a failed query', () => {
  const NAME = 'Quillfeather';
  /** PostgreSQL repeats the value in its own words: invalid input syntax for type uuid. */
  const refused = sql`select ${NAME}::uuid`;
  let clinicId: string;

  beforeAll(async () => {
    ({ clinicId } = await seedBaseline());
    vi.stubEnv('DATABASE_URL', appPool.options.connectionString);
  });

  afterAll(async () => {
    await getDb().$client.end();
    await closePools();
  });

  const failureOf = (query: PromiseLike<unknown>) =>
    query.then(
      () => null,
      (error: unknown) => error,
    );

  it.each<[string, string, () => PromiseLike<unknown>]>([
    ['on its own', '22P02', () => getDb().execute(refused)],
    ['in a transaction', '22P02', () => getDb().transaction((tx) => tx.execute(refused))],
    ['through the other method', '22P02', () => getDb()._.session.all(refused)],
    [
      'over a duplicate, where PostgreSQL quotes the row',
      '23505',
      () => {
        const row = {
          clinicId,
          mrn: NAME,
          legalFirstName: 'Test',
          legalLastName: 'Patient',
          dateOfBirth: '1990-01-01',
        };
        return getDb().insert(schema.patient).values([row, row]);
      },
    ],
  ])('%s, keeps its SQL and its code and loses its values', async (_when, code, run) => {
    const error = await failureOf(run());

    expect(sqlStateOf(error)).toBe(code);
    expect(describeError(error)).toBe(`DrizzleQueryError <- DatabaseError(${code})`);
    expect(String(error)).toContain('$1');
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain(NAME);
  });

  it('keeps a connection error whole, because that is the diagnosis', async () => {
    const unreachable = drizzle(new Pool({ host: '127.0.0.1', port: 1 }));
    const printed = inspect(await failureOf(unreachable.execute(refused)));

    expect(printed).toContain('connect ECONNREFUSED 127.0.0.1:1');
    expect(printed).not.toContain(NAME);
  });
});
