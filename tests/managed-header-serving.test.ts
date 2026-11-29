import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTestStore } from './helpers/test-store.js';
import { deployRecordPath } from '../src/deploy-watch.js';
import type { Principal } from '../src/model.js';
import { ReleaseLine } from '../web/components/top-bar.js';
import { git, gitRepo } from './helpers/git-repo.js';

// GY-2964: the dashboard header of a managed install names the managed repository's own serving —
// what a deploy record naming it serves — never the control plane's own commit, and "not live yet"
// is counted only against a configured deploy. With none configured the header shows no release
// line (GY-3483); /api/status still names main's tip for Settings → Delivery.

const game = 'owner/openworld', plane = 'f'.repeat(40);
const operator: Principal = { id: 'operator', role: 'admin' };
const tokens = new Map([[operator.id, `operator-${'t'.repeat(32)}`]]);

let url: string, root: string;
let tipB = '', main = '';

/** One commit on main; returns its sha. */
const commit = async (what: string) => {
  await writeFile(join(root, 'game.txt'), `${what}\n`);
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', what);
  return git(root, 'rev-parse', 'HEAD');
};
const writeDeploy = async (record: Record<string, unknown>) => {
  await mkdir(join(root, '.graphyard'), { recursive: true });
  await writeFile(deployRecordPath(root), JSON.stringify({ failed: null, reason: null, ...record }));
};

// The control plane's own build identity, which is never the managed repository's serving commit.
useTestStore('managed-header-serving', { repository: game, credentials: [{ ...operator, token: tokens.get(operator.id)! }], serverOptions: { env: { GRAPHYARD_BUILD_SHA: plane } } }, async ctx => {
  // The shared checkout the header reads main's tip and the deploy record from.
  ({ root } = await gitRepo({ label: 'managed-header-root', files: { 'game.txt': 'the game\n' }, message: 'the game' }));
  tipB = await commit('second');
  main = await commit('third');
  process.env.GRAPHYARD_REPOSITORY_ROOT = root;
  ({ url } = ctx);
});
after(() => { delete process.env.GRAPHYARD_REPOSITORY_ROOT; });

const api = async (path: string) => {
  const response = await fetch(`${url}/api/${path}`, { headers: { Authorization: `Bearer ${tokens.get(operator.id)}` } });
  const body = await response.json() as any;
  if (!response.ok) throw Object.assign(new Error(body?.error ?? `HTTP ${response.status}`), { status: response.status });
  return body;
};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const line = (status: any) => text(renderToStaticMarkup(createElement(ReleaseLine, { status }))!);

test('unit:managed-header-names-repository-serving — a managed install\'s header names its own deploy or shows no release line, never the control plane\'s commit', async () => {
  // Without a deploy record naming the repository: unconfigured, with main's tip on status and no header line.
  const unconfigured = await api('status');
  assert.deepEqual({ ...unconfigured.deploy, repository: unconfigured.deploy.repository }, { repository: game, configured: false, tip: null, at: null, main, pending: null });
  assert.equal(line(unconfigured), '', 'no release line without a configured deploy');

  // With a configured deploy: its commit, and the merged changes main holds since it.
  await writeDeploy({ tip: tipB, at: new Date().toISOString(), repository: game });
  const configured = await api('status');
  assert.deepEqual({ configured: configured.deploy.configured, tip: configured.deploy.tip, main: configured.deploy.main, pending: configured.deploy.pending },
    { configured: true, tip: tipB, main, pending: 1 });
  const serving = line(configured);
  assert.match(serving, new RegExp(`Live: ${tipB.slice(0, 8)} · 1 change not live yet`));
  assert.ok(!serving.includes(plane.slice(0, 8)), 'the control plane\'s own commit is never named');

  // A record naming the control plane's own repository is not this repository's deploy (GY-2955).
  await writeDeploy({ tip: plane, at: new Date().toISOString(), repository: 'cryptob1/graphyard' });
  const foreign = await api('status');
  assert.equal(foreign.deploy.configured, false);
  assert.ok(!line(foreign).includes(plane.slice(0, 8)), 'the control plane\'s deploy record never serves the managed repository\'s header');
});
