import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runTests, trialFileTimeoutMs } from './helpers/run-tests.js';

// GY-3793: flow-numbers-computed-once-a-minute seeded its 7-day window only 1 minute inside the
// boundary and ran ANALYZE without VACUUM on 2,000,000 newly inserted rows. Under merge-trial load,
// rows could age out of the 7-day window before the test checked them and the first reads dirtied
// pages setting hint bits.
test('unit:flow-numbers-computed-once-a-minute-pinned — window seed stays safely inside the 7-day boundary beyond the trial timeout and vacuums events before timing reads', async () => {
  const source = await readFile(new URL('./flow-numbers-computed-once-a-minute.test.ts', import.meta.url), 'utf8');
  const match = source.match(/row\(WINDOW,\s*`now\(\)\s*-\s*interval '7 days'\s*\+\s*interval '(\d+) minutes?'`/);
  assert.ok(match, 'window seed defines a minute offset inside the 7-day boundary');
  const marginMs = Number(match[1]) * 60_000;
  assert.ok(marginMs > trialFileTimeoutMs, `window seed margin (${match[1]}m) must exceed trialFileTimeoutMs (${trialFileTimeoutMs}ms)`);
  assert.match(source, /VACUUM ANALYZE events/, 'fixture runs VACUUM ANALYZE events after seeding two million rows');
});

// GY-4259: tests/flow-numbers-computed-once-a-minute.test.ts runs `VACUUM ANALYZE events` and scales
// reltuples to 2,000,000 before checking EXPLAIN on flowLedgerSql. Because ANALYZE samples 30,000 of
// the 50,000 rows, the estimated window row count sits on the planner's tipping point between a plain
// `Index Scan using events_created on events` and a `Parallel Bitmap Heap Scan` backed by
// `Bitmap Index Scan on events_kind_created` (both valid created_at index range scans with no Seq Scan).
// The test's regex only matched `Index Scan using ... on events`, failing whenever PostgreSQL chose a
// `Bitmap Index Scan`. Setting `enable_indexscan=off` via PGOPTIONS deterministically forces the
// Bitmap Index Scan plan on every run without loading the host or changing any wait/timeout bound.
test('unit:flow-numbers-computed-once-a-minute-pinned — flowLedgerSql plan check accepts PostgreSQL Bitmap Index Scan plans on created_at', async () => {
  const pgOptions = `${process.env.PGOPTIONS ?? ''} -c enable_indexscan=off`.trim();
  const finished = await runTests({
    args: ['tests/flow-numbers-computed-once-a-minute.test.ts'],
    stdio: 'pipe',
    environment: { ...process.env, PGOPTIONS: pgOptions },
  });
  assert.equal(
    finished.code,
    0,
    `tests/flow-numbers-computed-once-a-minute.test.ts failed when PostgreSQL planned a Bitmap Index Scan:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`,
  );
});
