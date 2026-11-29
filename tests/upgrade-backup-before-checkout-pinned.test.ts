import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { restoreBackupFile, writeBackupFile } from '../src/backup.js';
import { Store } from '../src/store.js';
import { databaseUrl } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const execFileAsync = promisify(execFile);
const repositoryRoot = new URL('..', import.meta.url).pathname;

// GY-4237: tests/upgrade-backup-before-checkout.test.ts runs `db backup`, `db verify` and `db restore`
// on a >70 MB ledger under `--max-old-space-size=64`. In src/backup.ts, verifyBackupFile buffered up
// to 8 MB of parsed row objects in `streamedChunks` only to count them, and restoreBackupFile buffered
// 8 MB raw JSON chunks (`restoreChunkBytes = 8_000_000`) plus the joined string and pg wire buffer
// (~24 MB live per chunk). Together with the CLI baseline, live heap sat at ~54-55 MB under the 64 MB
// cap and OOM'd intermittently under merge-trial load.
// Wrapping `pool.connect()` pins the chunk size passed into `json_populate_recordset` deterministically
// on every run (8+ MB on the base tip vs <= 2 MB fixed), and running the real CLI under a 48 MB heap
// cap proves backup, verify and restore stay well inside the 64 MB test budget.
test('unit:upgrade-backup-before-checkout-pinned — streamed backup, verify and restore keep per-chunk memory bounded', async () => {
  const [sourceUrl, restoredUrl, cliRestoredUrl, directory] = await Promise.all([
    databaseUrl('backup-heap-src'),
    databaseUrl('backup-heap-res'),
    databaseUrl('backup-heap-cli'),
    temporaryDirectory('backup-heap-pinned'),
  ]);
  const backupFile = join(directory, 'large.json');
  const compileCache = join(directory, 'compile-cache');
  const rows = 200;

  for (const url of [sourceUrl, restoredUrl, cliRestoredUrl]) {
    const store = new Store(url);
    try { await store.init(); } finally { await store.close(); }
  }
  const client = new pg.Client({ connectionString: sourceUrl });
  await client.connect();
  try {
    await client.query(`INSERT INTO events(actor,kind,payload) SELECT 'seed','test.large',jsonb_build_object('blob',repeat(md5(i::text),3200)) FROM generate_series(1,${rows}) i`);
  } finally {
    await client.end();
  }

  const sourcePool = new pg.Pool({ connectionString: sourceUrl });
  const restorePool = new pg.Pool({ connectionString: restoredUrl });
  try {
    await writeBackupFile(sourcePool, backupFile);
    let maxChunkBytes = 0;
    const rawConnect = restorePool.connect.bind(restorePool);
    restorePool.connect = (async () => {
      const db = await rawConnect();
      const rawQuery = db.query.bind(db);
      db.query = ((text: unknown, params?: unknown[]) => {
        if (typeof text === 'string' && text.includes('json_populate_recordset') && typeof params?.[0] === 'string') {
          maxChunkBytes = Math.max(maxChunkBytes, params[0].length);
        }
        return (rawQuery as (...args: unknown[]) => unknown)(text, params);
      }) as typeof db.query;
      return db;
    }) as typeof restorePool.connect;

    const restored = await restoreBackupFile(restorePool, backupFile);
    assert.equal(restored.restored.events, rows);
    assert.ok(
      maxChunkBytes > 0 && maxChunkBytes <= 2_000_000,
      `restore chunk must stay <= 2 MB so 64 MB heap-capped trials have headroom (got ${maxChunkBytes} bytes)`,
    );
  } finally {
    await sourcePool.end();
    await restorePool.end();
  }

  const runCli = (dbUrl: string, args: string[]) =>
    execFileAsync(process.execPath, [join(repositoryRoot, 'bin/graphyard.mjs'), ...args], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      maxBuffer: 64_000_000,
      env: {
        ...process.env,
        DATABASE_URL: dbUrl,
        NODE_COMPILE_CACHE: compileCache,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=48`.trim(),
      },
    });

  const [verifiedOut, restoredOut] = await Promise.all([
    runCli(sourceUrl, ['db', 'verify', backupFile]),
    runCli(cliRestoredUrl, ['db', 'restore', backupFile]),
  ]);
  const verified = JSON.parse(verifiedOut.stdout);
  const cliRestored = JSON.parse(restoredOut.stdout);
  assert.equal(verified.valid, true);
  assert.equal(verified.rows.events, rows);
  assert.equal(cliRestored.counts.events, rows);
});
