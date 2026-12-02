import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Engine } from '../src/engine.js';
import { useTestStore } from './helpers/test-store.js';
import * as harness from './helpers/master-ux-harness.js';

let engine: Engine;
useTestStore('master_ux_harness_consolidated', {}, ctx => { engine = ctx.engine; engine.gitRunner = null; });

test('unit:master-page-ux-harness-consolidated — master-page-ux test files set up server and terminal bridge only through master-ux-harness', async () => {
  const entries = (await readdir(join(process.cwd(), 'tests'))).filter(name => /^master-page-ux-.*\.test\.ts$/.test(name)).sort();
  assert.equal(entries.length, 10, `expected 10 master-page-ux test files, found ${entries.length}`);

  let harnessUsers = 0;
  for (const name of entries) {
    const source = await readFile(join(process.cwd(), 'tests', name), 'utf8');
    assert.doesNotMatch(source, /\bbridgeTerminals\b/, `${name} must not call bridgeTerminals directly`);
    assert.doesNotMatch(source, /from ['"]\.\.\/src\/server\.js['"]/, `${name} must not import src/server.js directly`);
    assert.doesNotMatch(source, /function\s+inProcessHerdrStream\b/, `${name} must not define a copy of inProcessHerdrStream`);
    if (/\bstartMasterUxServers\b/.test(source)) harnessUsers++;
  }
  assert.equal(harnessUsers, 7, 'all 7 server-backed master-page-ux test files must use startMasterUxServers');

  const startMasterUxServers = (harness as Record<string, any>).startMasterUxServers;
  assert.equal(typeof startMasterUxServers, 'function', 'startMasterUxServers must be exported from master-ux-harness');

  let hookedDrops = 0;
  const shared = await startMasterUxServers(engine, {
    count: 1,
    tempPrefix: 'master-ux-harness-proof',
    beforeDropTerminals: async ({ drops, readPane }: { drops: number; readPane: () => Promise<string | null> }) => {
      hookedDrops = drops;
      assert.equal(await readPane(), 'w1:master');
    },
  });
  try {
    const parsed = JSON.parse(shared.config) as { controlUrl: string; slots: Array<{ site: string; url: string }> };
    assert.equal(parsed.slots.length, 1);
    const rootRes = await fetch(`${parsed.slots[0]!.url}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(shared.boots(), 1, 'tracks dashboard root boots');

    const badRes = await fetch(`${parsed.controlUrl}/slot/99/drop-terminals`, { method: 'POST', body: '{}' });
    assert.equal(badRes.status, 404, 'control server rejects unknown slot with 404');

    const dropRes = await fetch(`${parsed.controlUrl}/slot/0/drop-terminals`, { method: 'POST', body: '{}' });
    assert.equal(dropRes.status, 200);
    assert.equal(hookedDrops, 1);
    assert.equal(shared.drops(), 1);

    const resetRes = await fetch(`${parsed.controlUrl}/slot/0/reset`, {
      method: 'POST',
      body: JSON.stringify({ logFile: join(parsed.slots[0]!.site, 'herdr-1.log') }),
    });
    assert.equal(resetRes.status, 200);
  } finally {
    await shared.close();
  }
});
