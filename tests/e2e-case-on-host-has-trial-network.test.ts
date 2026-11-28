import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { outdatedShimAttention } from '../src/merge-writer/remote-shards.js';
import { readHostReadings } from '../src/hosts.js';
import { liveModernVerbs, liveOldestVerbs } from './helpers/shard-hosts.js';
import { trialE2eHosts } from './helpers/trial-e2e-hosts.js';

// GY-4140 AC-1: an e2e case placed on a test machine gets the network a local trial gives it (Docker's
// bridge, outbound allowed): its serve fetches a file over HTTP from a server on the host's network and
// the case passes there. A test shard on the same host still has no network. A host on a helper without
// run-e2e:1 (the live machines' helpers) stays ready and keeps its shards; its e2e cases run here.

const proof = 'integration:e2e-case-on-host-has-trial-network';
let server: Server, fixture: Awaited<ReturnType<typeof trialE2eHosts>>;

before(async () => {
  server = createServer((_, response) => response.end('toolchain'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const file = `http://127.0.0.1:${(server.address() as AddressInfo).port}/toolchain.tar.gz`;
  fixture = await trialE2eHosts('gy-4140-network', { current: null, modern: liveModernVerbs, oldest: liveOldestVerbs }, port => ({
    // As hwd-backend's serve downloads its toolchain at start: no network, no serve.
    'serve.cjs': `fetch(${JSON.stringify(file)}).then(r => r.text()).then(body => { if (body !== 'toolchain') process.exit(2); require('node:http').createServer((request, response) => response.end('{}')).listen(${port}, '127.0.0.1'); }, error => { console.error(String(error)); process.exit(2); });\n`,
    // The test shard records a failure when it reaches that same server.
    'scripts/tests.mjs': `import { appendFileSync, readFileSync } from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
const reached = await fetch(${JSON.stringify(file)}, { signal: AbortSignal.timeout(3000) }).then(() => true, () => false);
for (const file of readFileSync(at('--files-from'), 'utf8').split('\\n').filter(Boolean)) appendFileSync(at('--durations'), JSON.stringify({ file, passed: !reached, durationMs: 1 }) + '\\n');
console.log(reached ? 'the shard reached the network' : 'the shard has no network');
process.exit(reached ? 1 : 0);
`,
  }));
});
after(async () => { await fixture?.restore(); server?.close(); });

test(`${proof} — an e2e case on a host fetches over the network and passes; a test shard there has none; an older helper's host keeps its e2e cases here and stays ready`, { timeout: 600_000 }, async () => {
  const ran = await fixture.trial(['gy-compute@current'], ['e2e:alpha']);
  const entry = ran.result.e2e?.find(item => item.case === 'alpha');
  assert.deepEqual(ran.where('alpha'), ['current'], `alpha runs on the host: ${JSON.stringify(ran.ran)}\n${ran.result.logTail}`);
  assert.deepEqual([entry?.executed, entry?.failed, entry?.host], [1, 0, 'gy-compute@current'], `the serve fetched its file and the case passed: ${JSON.stringify(entry)}`);
  assert.ok((ran.latest?.remote ?? 0) > 0, `the test shard ran on the host: ${JSON.stringify(ran.latest)}`);
  assert.deepEqual([ran.result.tests.failed, ran.result.tests.passed], [[], 1], `the shard on the host had no network: ${ran.result.logTail}`);

  for (const name of ['modern', 'oldest']) {
    const older = await fixture.trial([`gy-compute@${name}`], ['e2e:alpha']);
    assert.deepEqual(older.where('alpha'), ['here'], `alpha runs here, not on ${name}'s older helper: ${JSON.stringify(older.ran)}\n${older.result.logTail}`);
    assert.equal(older.latest?.hosts.find(host => host.name === `gy-compute@${name}`)?.away, false, `${name} stays ready`);
    assert.ok((older.latest?.remote ?? 0) > 0, `${name} still takes the test shard`);
  }

  const file = join(fixture.hosts.root, 'hosts.json');
  await writeFile(file, JSON.stringify(['current', 'modern', 'oldest'].map(name => ({ target: `gy-compute@${name}`, login: `gy-compute@${name}`, addedAt: 'x' }))));
  const readings = (await readHostReadings([], { file })).slice(1);
  const lines = outdatedShimAttention(readings).filter(line => /e2e cases run on this machine/.test(line.text));
  assert.deepEqual(lines.map(line => line.subject).sort(), ['host gy-compute@modern', 'host gy-compute@oldest'], `status says so in one line for each older helper's host: ${JSON.stringify(outdatedShimAttention(readings))}`);
  assert.equal(readings.find(reading => reading.host === 'gy-compute@modern')?.away, false, 'readiness never depends on it');
});
