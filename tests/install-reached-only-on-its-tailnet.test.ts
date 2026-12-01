import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { request } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { servedInstall } from './helpers/served-install.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { api } from './helpers/api.js';
import { tailnetShare } from '../src/up.js';

// GY-4551: an install is reached only locally or on its owner's tailnet. No public link (Tailscale
// Funnel), no invites and no teammate roster: their routes, commands and dashboard controls are
// gone, while the owner's sign-in and every agent principal work as before.

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'bin', 'graphyard.mjs');
const reader = 'test-reader-reached-on-tailnet-0123456789';

/** Every source file under DIR, recursively. */
async function sources(dir: string): Promise<string[]> {
  const entries = await readdir(join(root, dir), { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? sources(join(dir, entry.name)) : [join(dir, entry.name)]))).flat();
}

/** One GET over the install's serve socket, as `tailscale serve` proxies the tailnet to it. */
const overSocket = (socketPath: string, path: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
  const req = request({ socketPath, path, headers: { Host: 'yard.tail-test.ts.net:4310', ...headers } }, res => { res.resume(); resolve(res.statusCode ?? 0); });
  req.on('error', reject);
  req.end();
});

test('e2e:install-reached-only-on-its-tailnet — no public link, invite or teammate route, command or control remains; up serves tailnet-only; the owner and agent principals sign in as before', async () => {
  const install = await servedInstall('reached_on_tailnet', { principals: [{ id: 'viewer', role: 'reader', sessionKind: 'human', token: reader }] });
  const directory = await temporaryDirectory('reached-on-tailnet');
  const socket = await install.http.serveSocket(join(directory, 'serve.sock'));
  try {
    const as = (token: string, path: string, body?: unknown) => api(install.base, token, path, { body });

    // AC-1, AC-2: the public link, invite and teammate routes are gone, for the owner too.
    for (const [path, body] of [['team-access', undefined], ['team-access/public-link', undefined], ['team-access/public-link', { on: true }], ['team-access/host', undefined],
      ['invites', { name: 'ana@example.com', role: 'viewer', days: 7 }], ['invites/ana%40example.com/revoke', {}]] as const)
      assert.equal((await as(install.operator, path, body)).status, 404, `${path} is not served`);
    // Status carries no public-link line, and Home's incidents none of that kind.
    const status = (await as(install.operator, 'status')).body;
    assert.equal('publicLink' in status, false, 'status has no public link');

    // AC-2: a Tailscale login on the serve socket is nobody: the tailnet reaches the install, and the owner still signs in.
    assert.equal(await overSocket(join(directory, 'serve.sock'), '/api/status', { 'Tailscale-User-Login': 'ana@example.com' }), 401, 'a Tailscale login header admits no one');
    assert.equal(await overSocket(join(directory, 'serve.sock'), '/api/status', { Authorization: `Bearer ${install.operator}` }), 200, 'the owner reaches the install over the tailnet');

    // AC-1: up shares the install with tailscale serve on its own port, never Funnel, and no source runs Funnel.
    assert.deepEqual(tailnetShare('http://127.0.0.1:4310', { dnsName: 'yard.tail-test.ts.net.', ip: '100.64.0.7' })?.command, ['tailscale', 'serve', '--bg', '--http=4310', 'http://127.0.0.1:4310']);
    for (const file of [...await sources('src'), ...await sources('web')]) {
      const text = await readFile(join(root, file), 'utf8');
      assert.doesNotMatch(text, /'funnel'|tailscale funnel|AllowFunnel/, `${file} never runs Tailscale Funnel`);
      assert.doesNotMatch(text, /team-access|team_members|team_invites|\/api\/invites|'invites'|public-link/, `${file} references no team access, invite or public link`);
    }
    assert.equal((await readdir(join(root, 'web', 'components'))).some(name => /invite|public-link/.test(name)), false, 'no invite or public-link component');

    // AC-1, AC-2: the CLI has no invite, team-access or public-link command.
    const env = { ...process.env, GRAPHYARD_URL: install.base, GRAPHYARD_TOKEN: install.operator };
    for (const args of [['invite', 'ana@example.com', '--role', 'viewer'], ['team-access', 'status'], ['lead', 'public-link', 'off']]) {
      const failed = await promisify(execFile)(process.execPath, [cli, ...args], { cwd: directory, env }).then(() => null, (error: { code: number; stderr: string }) => error);
      assert.ok(failed && failed.code !== 0, `mainworks ${args.join(' ')} is not a command`);
      assert.doesNotMatch(failed.stderr, /public link|invite link|Teammates/i, `mainworks ${args.join(' ')} prints no sharing output`);
    }
    const help = (await promisify(execFile)(process.execPath, [cli, '--help'], { cwd: directory, env })).stdout;
    assert.doesNotMatch(help, /\binvite NAME|team-access|public-link/, 'help lists no sharing command');

    // AC-3: the owner's one-time sign-in link opens a human admin session once; a spent link is refused.
    const { code } = (await as(install.operator, 'sign-in-links', {})).body;
    const opened = await as('', 'sign-in', { code });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.deepEqual([opened.body.actor.id, opened.body.actor.role, opened.body.actor.sessionKind], ['operator', 'admin', 'human']);
    assert.equal((await as(opened.body.token, 'status')).body.actor.id, 'operator', 'the owner\'s session reads status');
    assert.equal((await as(opened.body.token, 'typed-input')).status, 200, 'the owner reads what was typed into the Lead');
    const spent = await as('', 'sign-in', { code });
    assert.equal(spent.status, 401);
    assert.match(spent.body.error, /already used or has expired/);

    // AC-3: agent principals mint and authenticate as before; a reader reads, files nothing and never sees the Lead's pane.
    const worker = (await as(install.loop, 'worker-identities', { id: 'worker-1' })).body.token as string;
    assert.equal((await as(worker, 'status')).body.actor.role, 'worker');
    const reporter = (await as(install.loop, 'reporter-identities', { id: 'install-b' })).body.token as string;
    assert.equal((await as(reporter, 'status')).body.actor.role, 'reporter');
    assert.equal((await as(install.loop, 'typed-input')).status, 200, 'the loop\'s coordinator reads typed input');
    assert.equal((await as(reader, 'status')).status, 200, 'a reader reads');
    assert.equal((await as(reader, 'typed-input')).status, 403, 'a reader never sees the Lead\'s pane');
    const filed = await as(reader, 'work', { type: 'chore', priority: 3, title: 'Filed by a reader', why: 'w', simplest: 's', criteria: [{ id: 'AC-1', text: 'x', proofs: ['e2e:smoke'] }] });
    assert.equal(filed.status, 403, `a reader files no work: ${JSON.stringify(filed.body)}`);
  } finally { socket.close(); await install.close(); }
});
