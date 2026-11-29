import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { databaseUrl } from './helpers/postgres.js';

// GY-4175: tests/events-retention-bounded.test.ts flaked under load when bare COMMITs exceeded
// statementBoundMs (2,000 ms). Throwaway warm clusters (src/e2e/warm-postgres.ts) disabled fsync
// but left synchronous_commit and full_page_writes on, so every COMMIT across the shared test
// cluster still serialized on WALWriteLock and blocked on WAL writes under concurrent I/O load.
test('unit:events-retention-bounded-pinned — throwaway warm clusters disable synchronous_commit and full_page_writes while events-retention-bounded keeps its 2 s statement bound', async () => {
  const client = new pg.Client({ connectionString: await databaseUrl('retention-commit-pin') });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string; setting: string }>(
      "SELECT name, setting FROM pg_settings WHERE name IN ('fsync', 'synchronous_commit', 'full_page_writes') ORDER BY name",
    );
    const settings = Object.fromEntries(rows.map(row => [row.name, row.setting]));
    assert.equal(settings.fsync, 'off', 'throwaway cluster runs with fsync off');
    assert.equal(settings.synchronous_commit, 'off', 'throwaway cluster runs with synchronous_commit off so COMMIT never blocks on shared WAL flushes under load');
    assert.equal(settings.full_page_writes, 'off', 'throwaway cluster runs with full_page_writes off to avoid redundant full-page WAL writes when fsync is off');
  } finally {
    await client.end();
  }

  // Keep the 2 s statement bound intact in tests/events-retention-bounded.test.ts.
  const source = readFileSync(new URL('./events-retention-bounded.test.ts', import.meta.url), 'utf8');
  assert.match(source, /const statementBoundMs = 2_000\b/, 'events-retention-bounded keeps the 2,000 ms statement bound');
  assert.match(source, /assert\.ok\(slowest\.ms < statementBoundMs\b/, 'events-retention-bounded still enforces statementBoundMs on every statement');
});
