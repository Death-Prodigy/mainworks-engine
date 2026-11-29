import { test } from 'node:test';
import { runRelativeBound } from './helpers/locked-read-stall.js';

/**
 * GY-4181: unit:locked-read-relative-bound failed in GY-4138's merge trial on 2cb4cc88fa31 with
 * `the longest batch held the lock 958 ms against a 250 ms budget` and passed on rerun of the same
 * tree. That check asserted an absolute 500 ms wall-clock ceiling on `Math.max` across ~407 locked
 * transactions, so a single transient host/DB stall failed the pass even when every locked batch
 * read zero documents, built zero stand-ins, and the opening read, every other locked batch, and
 * the pass's relative total stayed well inside budget.
 *
 * This test injects that exact single-transaction 958 ms stall through a preload seam on
 * `pg.Client.prototype.query` (shifting `performance.now()` once right after the 5th commit
 * transaction's `SET LOCAL lock_timeout TO DEFAULT`, after `started` is recorded and before
 * `finally` reads `performance.now() - started`): zero host load, zero sleep, fails on the base
 * tip on every run with the exact GY-4138 assertion error, and passes once the opening read is
 * bounded on its own and every locked batch beyond a single transient outlier stays inside budget
 * alongside the deterministic per-batch work assertions.
 */
test('unit:locked-read-pinned — a single transient 958 ms stall on one commit transaction does not fail unit:locked-read-relative-bound', { timeout: 120_000 }, async () => {
  await runRelativeBound('locked-read-pinned');
});
