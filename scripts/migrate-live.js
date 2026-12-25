/**
 * Applies new migrations to the live database. Run it before pushing a release that has one.
 *
 * Only the owner of the database may change its tables, and the owner can also edit the audit
 * log. So the owner's address is stored nowhere: not with the live site, where a break-in
 * would find it, and not in GitHub. Vercel shows it to whoever is signed in there. This takes
 * it from the clipboard, clears the clipboard, and keeps it in memory for the one run.
 *
 * shortcut: reads the clipboard of Windows only. Anywhere else, set DATABASE_MIGRATION_URL
 * and run `npm run db:migrate`.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { Client } from 'pg';

function stop(why) {
  console.error(`\n${why}\nDo not push yet.`);
  process.exit(1);
}

console.log(
  'Open the live database in Vercel (Storage, cliniqo-live) and click "Copy Snippet".\n' +
    'Waiting for it. There is nothing to type here, and the password is never shown.',
);

/*
 * The first Neon address in whatever was copied, up to its options: those are about
 * encryption, which migrate.js decides. A password still hidden behind stars does not match.
 */
let address;
while (!address) {
  const copied = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', 'Get-Clipboard -Raw'],
    { encoding: 'utf8' },
  );
  address = copied.match(
    /postgres(?:ql)?:\/\/[^\s'"*?]+\.neon\.tech(?::\d+)?\/[^\s'"?]+/,
  )?.[0];
  if (!address) await sleep(2000);
}
execFileSync('clip.exe', { input: '' });

// The pooled address shares its connections, and migrate.js needs one of its own.
address = address.replace('-pooler.', '.');

try {
  const client = new Client({
    connectionString: address,
    ssl: { rejectUnauthorized: true },
  });
  await client.connect();
  const { rows } = await client.query(
    `SELECT to_regclass('public.audit_event') IS NOT NULL AS is_cliniqo`,
  );
  await client.end();

  if (!rows[0].is_cliniqo) {
    stop(
      'This database has never held Cliniqo, so it is not the live one. It is unchanged.',
    );
  }
} catch (error) {
  stop(`Could not open the database: ${error.message || error.code}`);
}

const { status } = spawnSync(process.execPath, ['scripts/migrate.js'], {
  stdio: 'inherit',
  env: { ...process.env, DATABASE_MIGRATION_URL: address, DATABASE_SSL: 'verify' },
});
if (status !== 0) stop('The live database is not ready.');

console.log(
  '\nThe live database is ready. It is safe to push.\n' +
    'If Windows keeps a clipboard history (Win+V), clear it there too.',
);
