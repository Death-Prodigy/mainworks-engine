import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseRepositoryConfig } from '../src/model-boundary/documentation.js';
import { liveRelease } from '../src/deploy-watch.js';
import { shippedCounts } from '../src/model/board.js';
import type { Work } from '../src/model/work.js';
import { gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { until } from './helpers/until.js';

// GY-3452: shipped means live. Of the week's merges, only those the live commit contains are
// shipped; the rest are waiting to go live. An install that deploys elsewhere (lumina-investor on
// Railway) declares app.healthUrl in graphyard.json; Mainworks reads the live commit from it.

test('integration:shipped-means-live — shipped counts only merges the live commit contains; app.healthUrl names that commit, and merges it contains become shipped', async () => {
  const { root, git } = await gitRepo({ label: 'shipped-live' });
  const commit = (message: string) => { git('commit', '-q', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD'); };
  commit('base');
  const merges = ['GY-1', 'GY-2', 'GY-3'].map(key => ({ key, sha: commit(key) }));
  const main = merges.at(-1)!.sha;
  const now = Date.now();
  const work = merges.map(({ key, sha }, n) => ({ id: key, key, title: key, stage: 'done', delivery: { mergedAt: new Date(now - (3 - n) * 3_600_000).toISOString(), mergeSha: sha, authorizationRevision: 1 } }) as unknown as Work);
  const read = async (args: readonly string[]) => git(...args);
  const keys = (counts: ReturnType<typeof shippedCounts>) => ({ shipped: counts.shipped.map(w => w.key), waiting: counts.waiting.map(w => w.key) });

  // Nothing names a live commit: nothing is claimed shipped, every merge waits to go live.
  assert.equal(await liveRelease(root, null, main, work, read), null);
  assert.deepEqual(keys(shippedCounts(work, null, now)), { shipped: [], waiting: ['GY-1', 'GY-2', 'GY-3'] });

  // A served commit (the serve or deploy record) holding the first merge: it alone is shipped.
  const served = await liveRelease(root, merges[0].sha, main, work, read);
  assert.deepEqual(served, { commit: merges[0].sha, waiting: ['GY-2', 'GY-3'] });
  assert.deepEqual(keys(shippedCounts(work, served, now)), { shipped: ['GY-1'], waiting: ['GY-2', 'GY-3'] });

  // app.healthUrl declared: its answer is the live commit — a JSON field, like lumina's /version, then a plain sha.
  let body = JSON.stringify({ commit: merges[1].sha.slice(0, 12) });
  const { url: serverUrl, close } = await listen((_request, response) => response.end(body));
  try {
    const url = `${serverUrl}/version`;
    const declared = JSON.stringify({ app: { healthUrl: url } });
    assert.equal(parseRepositoryConfig(declared).app?.healthUrl, url, 'graphyard.json accepts app.healthUrl');
    await writeFile(join(root, 'graphyard.json'), declared);
    const health = await liveRelease(root, merges[0].sha, main, work, read, { now });
    assert.deepEqual(health, { commit: merges[1].sha, waiting: ['GY-3'] }, 'the health URL wins over the served record');
    assert.deepEqual(keys(shippedCounts(work, health, now)), { shipped: ['GY-1', 'GY-2'], waiting: ['GY-3'] });
    // The host deploys the newest merge; the next poll a minute on asks again in the background,
    // and once it answers that merge becomes shipped.
    body = `${main}\n`;
    const deployed = await until(async () => {
      const current = await liveRelease(root, null, main, work, read, { now: now + 61_000 });
      return current?.commit === main ? current : null;
    }, 'live release reports main', 2_000, 20);
    assert.deepEqual(deployed, { commit: main, waiting: [] });
    assert.deepEqual(keys(shippedCounts(work, deployed, now)), { shipped: ['GY-1', 'GY-2', 'GY-3'], waiting: [] });
  } finally { await close(); }
});
