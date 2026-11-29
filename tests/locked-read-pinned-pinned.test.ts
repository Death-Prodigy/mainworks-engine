import { test } from 'node:test';
import { runRelativeBound } from './helpers/locked-read-stall.js';

/**
 * GY-4266: the race, made certain. When another test runs in the child beside the bench, the seam
 * holds the bench's 6th commit transaction, with the coordination lock taken, until that test issues
 * its next query, then jumps the clock 600 ms: the sibling's synchronous seeding blocking the event
 * loop during one more locked batch. With no sibling test in the child nothing is held or jumped. On
 * the base tip the child named both core cases, so this failed on every run; it passes once the
 * child runs the bench's case alone.
 */
test('unit:locked-read-pinned-pinned — no sibling test runs beside the stalled pass, so its work cannot stretch a second locked batch', { timeout: 120_000 }, async () => {
  await runRelativeBound('locked-read-pinned-pinned', `
const bench = name => /^locked_read_relative/.test(name ?? '');
let siblingDatabases = 0, nextSiblingQuery = () => {};
hooks.query = (client, sql) => {
  const created = /^CREATE DATABASE "([^"]+)"/.exec(sql ?? '');
  if (created && !bench(created[1])) siblingDatabases++;
  if (client.database && client.database !== 'postgres' && !bench(client.database)) nextSiblingQuery();
};
hooks.commitLock = (count, value) => {
  if (count !== 6 || siblingDatabases === 0) return value;
  return new Promise(resolve => { nextSiblingQuery = () => { nextSiblingQuery = () => {}; offsetMs += 600; resolve(value); }; });
};
`);
});
