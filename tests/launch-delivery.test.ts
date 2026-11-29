import { test } from './helpers/loop-state.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Work } from '../src/model.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { agentStartCeilingMs, agentStartTimeoutMs, awaitRuntimeStart, launchCommand, launchCommandLimit, launchDelivery, paneLastLine, SessionStartError, startAgentSession, writeLaunchFiles } from '../src/master/launch.js';
import { loadMasterConfig, saveProducerProfile, setupMaster } from '../src/master/config.js';
import { type HerdrAgent } from '../src/master/herdr.js';
import { launchAuthorization } from '../src/repository-setup.js';
import { launchProducer, producerPrompt, readProducerLedger } from '../src/producer.js';
import { bounded, dispatchFailureReasonLimit, emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { type DispatchEffects } from '../src/dispatch/effects.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { registryFixture } from './helpers/registry-fixture.js';
import { expandTypedCommand, typedRuntime } from './helpers/launch-shell.js';
import { launchProgram, outputAfterCommand } from '../src/master/launch.js';
import { runtimeAdapters } from '../src/master/runtimes.js';
import { accountLaunch, registryLaunchArgs } from '../src/master/environments.js';
import { knownRuntimes } from '../src/install/runtimes.js';
import { connectProvider, type FleetLaunchAccount } from '../src/fleet.js';
import { proposedRuntimes } from '../src/model/registry-proposal.js';
import { workFixture } from './helpers/work-fixture.js';
import { observationFixture } from './helpers/observation-fixture.js';
// Time-bomb allowance (GY-1694): 2026-09-22 and 2026-09-30 are virtual pane clocks the launcher's bounds read; the real new Date() only stamps snapshot/observation times on an item whose 2026-09-22 createdAt is already past.

// GY-121: a session launch types a short, constant-size command line that references the
// request and role files in the session's own checkout; the start bound reads the pane and tells
// a runtime that is starting from one that never started; a refused start is recorded with the
// pane's last line. One case per proof: unit:launch-command-bounded,
// unit:start-bound-reads-the-pane, integration:launch-refusal-names-the-screen,
// manual:launch-delivery-docs-review, unit:typed-runtime-reads-a-sourced-launch.

const launcher = fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url));
const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);
const H = sha40('a1'), B = sha40('b1');
const at = '2026-09-22T05:27:00.000Z';
const clock = Date.parse(at);
const coordinatorStatus = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
/** The error a call throws, for assertions on its fields. */
async function caught<T extends Error>(pending: Promise<unknown>, type: new (...args: any[]) => T): Promise<T> {
  try { await pending; } catch (error) { assert.ok(error instanceof type, `threw ${String(error)}`); return error as T; }
  assert.fail('nothing was thrown');
}
const producerVerify = async () => ({ actor: { id: 'proof-runner', role: 'producer', proofs: ['unit:*', 'integration:*'] } });
const producerArgs = ['--permission-mode', 'bypassPermissions', '--setting-sources', 'user', '--settings', '/home/operator/code/project/.graphyard/harness/producer-claude-producer.json'];

function work(overrides: Partial<Work> = {}): Work {
  const candidate = { sha: H, baseSha: B, pr: 121, branch: 'graphyard/gy-121-1', author: 'implementer' };
  return workFixture({ id: 'work-121', key: 'GY-121', title: 'Producers die at the start bound', type: 'bug', priority: 0,
    criteria: [{ id: 'AC-1', text: 'Bounded', proofs: ['unit:launch-command-bounded', 'integration:launch-refusal-names-the-screen'] }],
    stage: 'review', revision: 7, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1,
    workspaces: [{ host: 'h', path: '/w/gy-121', branch: 'graphyard/gy-121-1', epoch: 1, owner: 'implementer' }], candidate, submission: { epoch: 1, pr: 121 },
    observation: observationFixture(candidate), gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }], ...overrides });
}
// Dispatch no longer opens producer requests (GY-1235: proofs gate nothing), but the producer
// launcher and the dispatcher's launch of a standing request remain: the requests are built by hand.
const requested = () => {
  const item = work(); reconcileAutoDispatch(item, [item], new Date(clock));
  for (const group of ['unit', 'integration'] as const)
    item.autoDispatch!.producers.push({ id: `producer-${group}`, kind: 'producer', group, proofs: item.criteria[0].proofs.filter(proof => proof.startsWith(`${group}:`)), sha: H, baseSha: B, policyRevision: 1, pr: 121, requestedAt: at, reason: 'unproven', state: 'requested' });
  return item;
};

/** A master installed in a throwaway repository with one Claude producer profile, its credential outside it. */
async function installed() {
  const root = await temporaryDirectory('launch-delivery'), credentials = await temporaryDirectory('launch-delivery-credentials');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/project.git'], { cwd: root });
  await setupMaster(root, { url: 'https://graphyard.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: launcher, credentialDirectory: credentials, herdrWorkspace: 'w1V' }, coordinatorStatus as typeof fetch);
  const credential = join(credentials, 'producer.token'); await writeFile(credential, 'producer-token-'.padEnd(40, 'x'), { mode: 0o600 });
  await saveProducerProfile(root, { name: 'claude-producer', principal: 'proof-runner', agentName: 'produce-a', kind: 'claude', credentialFile: credential, concurrency: 1, agentArgs: ['--setting-sources', 'user'] }, producerVerify);
  return { root };
}

/** The positional prompt Claude Code would read from its arguments. */
function positionalOf(words: string[]) {
  const valued = new Set(['--permission-mode', '--setting-sources', '--settings', '--append-system-prompt', '--append-system-prompt-file', '--ask-for-approval', '--sandbox', '-c', '--add-dir', '--model']);
  for (let index = 0; index < words.length; index++) {
    if (valued.has(words[index])) { index++; continue; }
    if (!words[index].startsWith('-')) return words[index];
  }
  return null;
}

/**
 * A Herdr pane on a virtual clock: `pane run` records the typed line, `agent get` answers from a
 * timeline of what Herdr would report at each moment, `pane read` returns the terminal text, and
 * the launcher's wait advances the clock instead of sleeping.
 */
class FakePane {
  calls: string[][] = [];
  now = clock;
  typed: string | null = null;
  renamed: string | null = null;
  constructor(private timeline: (elapsedMs: number) => { agent?: Partial<HerdrAgent> | null; screen?: string }) {}
  wait = (ms: number) => { this.now += ms; };
  run = (_command: string, args: string[]): string => {
    this.calls.push(args);
    const json = (result: unknown) => JSON.stringify({ result });
    const shown = this.timeline(this.now - clock);
    if (args[0] === 'pane' && args[1] === 'run') { this.typed = args[3]; return ''; }
    if (args[0] === 'pane' && args[1] === 'process-info') return shown.agent ? json({ process_info: { shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ argv: [shown.agent.agent === 'cursor' ? 'agent' : shown.agent.agent] }] } }) : json({});
    if (args[0] === 'pane' && args[1] === 'read') return shown.screen ?? '';
    if (args[0] === 'agent' && args[1] === 'get') return shown.agent ? json({ agent: { pane_id: args[2], ...shown.agent } }) : JSON.stringify({ error: { code: 'agent_not_found', message: `agent target ${args[2]} not found` } });
    if (args[0] === 'agent' && args[1] === 'rename') { this.renamed = args[3]; return json({ agent: shown.agent }); }
    if (args[0] === 'tab' && args[1] === 'create') return json({ root_pane: { pane_id: 'w1V:pR6', tab_id: 'w1V:tR5' } });
    if (args[0] === 'pane' && args[1] === 'list') return json({ panes: [] });
    return json({});
  };
  // These cases read the pane against a 30 s bound; the default is run.launchStartSeconds (GY-413).
  bounds() { return { clock: () => this.now, wait: this.wait, timeoutMs: 30_000 }; }
}
const readyAtOnce = () => ({ agent: { agent: 'claude', agent_status: 'idle' }, screen: ' ▐▛███▛█   Claude Code v2.1.278\n❯ \n' });
const echoLine = 'vish@host ~/code/project ❯ GY=/home/vish/code/project/.graphyard/launch/produce-a; claude --permission-mode bypassPermissions --setting-sources user --settings /home/vish/co';

test('unit:launch-command-bounded — the typed launch command line is short and constant-size: the request and the role authorization are files in the session checkout (mode 0600) that the line references, so a 20 KB request types at most 512 bytes and reaches the runtime exactly', async () => {
  const directory = await temporaryDirectory('launch-checkout');
  // A 20 KB request with every character the shell could trip on: quotes, dollars, backticks, newlines.
  const request = `Produce trusted evidence for GY-121 at ${H}. It's "quoted", costs $5, runs \`tests\`, and says: don't stop.\n${'The proof group is integration; run every case, skip none, and submit pass or fail. '.repeat(250)}`;
  assert.ok(Buffer.byteLength(request) > 20_000, `the request is ${Buffer.byteLength(request)} bytes`);
  const role = launchAuthorization.replace(/\s+/g, ' ');
  const pane = new FakePane(readyAtOnce);
  const started = await startAgentSession('produce-a', 'claude', 'w1V:pR6', producerArgs, request, pane.run, { directory, role, ...pane.bounds() });
  assert.equal(started.delivery, 'request');
  assert.equal(pane.renamed, 'produce-a', 'the started runtime takes the session name in Herdr');
  const typed = pane.typed!;
  assert.ok(Buffer.byteLength(typed) <= launchCommandLimit, `the typed command is ${Buffer.byteLength(typed)} bytes, within ${launchCommandLimit}`);
  assert.equal(typed, started.command);
  assert.equal(typed.includes('Produce trusted evidence'), false, 'the request text is not typed'); assert.equal(typed.includes(role.slice(0, 40)), false, 'the authorization is not typed');
  assert.equal(pane.calls.some(call => call[0] === 'agent' && call[1] === 'start'), false, 'nothing rides herdr agent start as an argument');
  assert.equal(pane.calls.some(call => call[0] === 'agent' && call[1] === 'prompt'), false, 'nothing is pasted');
  // The files: the exact text, private, inside the checkout, and the line binds their stem once.
  assert.deepEqual(started.files, { stem: join(directory, '.graphyard/launch/produce-a'), role: join(directory, '.graphyard/launch/produce-a.role'), request: join(directory, '.graphyard/launch/produce-a.request') });
  assert.equal(await readFile(started.files.request!, 'utf8'), request, 'the request file holds the exact text');
  assert.equal(await readFile(started.files.role!, 'utf8'), role);
  for (const file of [started.files.request!, started.files.role!]) assert.equal((await stat(file)).mode & 0o777, 0o600, `${file} is private`);
  assert.equal((await stat(join(directory, '.graphyard/launch'))).mode & 0o777, 0o700);
  assert.match(typed, /^GY='?[^;]+'?; claude --permission-mode bypassPermissions --setting-sources user --settings \S+ --append-system-prompt-file "\$GY\.role" "\$\(cat "\$GY\.request"\)"$/);
  // What the shell hands the runtime: the role file path behind its flag, the request as the positional prompt, verbatim.
  const expanded = expandTypedCommand(typed);
  assert.equal(expanded.stem, started.files.stem);
  assert.deepEqual(expanded.words.slice(0, 7), ['claude', ...producerArgs]);
  assert.equal(expanded.words[expanded.words.indexOf('--append-system-prompt-file') + 1], started.files.role);
  assert.equal(positionalOf(expanded.words.slice(1)), request, 'the runtime reads the exact request as its own first argument');
  // Constant size: a request forty times longer types the same line.
  const longer = new FakePane(readyAtOnce);
  await startAgentSession('produce-a', 'claude', 'w1V:pR6', producerArgs, request.repeat(40), longer.run, { directory, role, ...longer.bounds() });
  assert.equal(longer.typed, typed);
  assert.equal(await readFile(started.files.request!, 'utf8'), request.repeat(40), 'a launch under the same name replaces the file');

  // The other contracts reference the same file: OpenCode through --prompt, Gemini and Qwen through --prompt-interactive, Copilot through --interactive, the rest positionally.
  for (const [kind, expected] of [['opencode', '--prompt "$(cat "$GY.request")"'], ['codex', '"$(cat "$GY.request")"'], ['cursor', '"$(cat "$GY.request")"'], ['muse', '"$(cat "$GY.request")"'], ['pi', '"$(cat "$GY.request")"'],
    ['gemini', '--prompt-interactive "$(cat "$GY.request")"'], ['qwen', '--prompt-interactive "$(cat "$GY.request")"'], ['copilot', '--interactive "$(cat "$GY.request")"']] as const) {
    const other = new FakePane(() => ({ agent: { agent: kind, agent_status: 'working' }, screen: `${({ opencode: 'Ask anything…', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini' } as Record<string, string>)[kind] ?? kind} ready` }));
    const result = await startAgentSession(`${kind}-1`, kind, 'w1V:pR6', ['--flag'], request, other.run, { directory, ...other.bounds() });
    assert.ok(other.typed!.endsWith(` ${kind === 'cursor' ? 'agent' : kind} --flag ${expected}`), `${kind}: ${other.typed}`); assert.equal(result.delivery, 'request'); assert.equal(result.files.role, null);
    assert.ok(!other.calls.some(call => call[0] === 'agent' && call[1] === 'prompt'), `${kind}: nothing is pasted`);
  }
  // A runtime with no way to take its request on the command line is refused before anything is typed (GY-184), never pasted into.
  assert.equal(launchDelivery('aider'), 'paste'); assert.equal(launchDelivery(undefined), 'paste');
  const refused = new FakePane(() => ({ agent: { agent: 'aider', agent_status: 'idle' } }));
  await assert.rejects(startAgentSession('aider-1', 'aider', 'w1V:pR6', ['--yes-always'], request, refused.run, { directory, ...refused.bounds(), contract: { args: ['--yes-always'] } }), /refuses to launch the aider runtime: it has no way to take the session's first request on its command line/);
  assert.deepEqual(refused.calls, []);

  // A supervised worker: the same references after `node CLI watch KEY EPOCH -- KIND`; still bounded with the longest runtime path seen in practice.
  const worker = launchCommand('claude', producerArgs, writeLaunchFiles(directory, 'claude-primary', { role, request }), ['/home/operator/.local/share/mise/installs/cursor-agent/2026.09.18-9a7762b/dist-package/node', '/home/operator/code/project/bin/graphyard.mjs', 'watch', 'GY-121', '1', '--']);
  assert.ok(Buffer.byteLength(worker) <= launchCommandLimit, `${Buffer.byteLength(worker)} bytes`);
  assert.match(worker, / watch GY-121 1 -- claude /);
  assert.equal(positionalOf(expandTypedCommand(worker).words.slice(expandTypedCommand(worker).words.indexOf('--') + 2)), request);
  // A line that would exceed the bound — long writable roots beside a long stem — moves the
  // runtime's words into STEM.launch and the typed line sources it: still bounded, same words.
  const deep = join(directory, 'a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100));
  const long = writeLaunchFiles(deep, 'produce-a', { role, request });
  const sourced = launchCommand('claude', [...producerArgs, '--add-dir', deep], long);
  assert.ok(Buffer.byteLength(sourced) <= launchCommandLimit, `${Buffer.byteLength(sourced)} bytes`);
  assert.equal(sourced, `GY=${long.stem}; . "$GY.launch"`);
  assert.equal(statSync(`${long.stem}.launch`).mode & 0o777, 0o600);
  // The pane's own shell runs it: a stand-in `claude` prints the words it is started on.
  const sourcedWords = execFileSync('bash', ['-c', `claude() { printf '%s\\0' "$@"; }; ${sourced}`], { encoding: 'utf8' }).split('\0').slice(0, -1);
  assert.equal(positionalOf(sourcedWords), request); assert.ok(sourcedWords.includes(deep)); assert.equal(sourcedWords[sourcedWords.indexOf('--append-system-prompt-file') + 1], long.role);
  // Only a stem too long for even that line is refused before anything is typed, naming its length.
  assert.throws(() => launchCommand('claude', producerArgs, { stem: join(directory, 'a'.repeat(500), '.graphyard/launch/produce-a'), role: 'x', request: 'y' }), /the launch command line is \d+ bytes, over the 512-byte bound/);
  // Words are quoted only when the shell needs it; a quote inside is escaped the POSIX way.
  assert.equal(launchCommand('codex', ['--model', 'o3', '-c', 'writable_roots=["/tmp/a b"]', "it's"], { stem: '/s', role: null, request: null }), `codex --model o3 -c 'writable_roots=["/tmp/a b"]' 'it'\\''s'`);

  // The real producer launcher types the same bounded line from the session's own checkout.
  const { root } = await installed();
  const config = await loadMasterConfig(root);
  const item = requested(), dispatch = item.autoDispatch!.producers[0];
  const live = new FakePane(readyAtOnce);
  const launched = await launchProducer(root, item, dispatch, config.producers[0], [], new Date().toISOString(), { run: live.run, start: live.bounds(), probe: registryFixture(config.hostId!, ['claude'], ['producer']).probe });
  assert.ok(Buffer.byteLength(live.typed!) <= launchCommandLimit, `the producer launch typed ${Buffer.byteLength(live.typed!)} bytes`);
  const { agentName } = (await readProducerLedger(root)).producers[0];
  const file = join(launched.checkout, `.graphyard/launch/${agentName}.request`);
  assert.equal(await readFile(file, 'utf8'), producerPrompt(config, { key: 'GY-121', pr: 121, sha: H, baseSha: B, policyRevision: 1, group: dispatch.group!, proofs: dispatch.proofs!, checkout: launched.checkout }, { principal: 'proof-runner' }), 'the request file inside the session checkout holds the producer\'s exact request');
  assert.equal(positionalOf(expandTypedCommand(live.typed!).args), await readFile(file, 'utf8'));
  assert.equal((await readProducerLedger(root)).producers[0].delivery, 'request');
});

// GY-2145: under a long temporary directory a worker's launch line exceeds the bound and sources
// STEM.launch, so tests that judge the runtime line read it through typedRuntime, not the typed line.
test('unit:typed-runtime-reads-a-sourced-launch — a worker launch under a long checkout path sources its runtime words from STEM.launch, and typedRuntime reads the same runtime line a short path types', async () => {
  const directory = await temporaryDirectory('launch-long');
  const args = (checkout: string) => ['--permission-mode', 'bypassPermissions', '--setting-sources', 'user', '--settings', join(checkout, '.graphyard/harness/worker-claude-worker.json')];
  const shape = / -- claude --permission-mode bypassPermissions --setting-sources user --settings \S+ --append-system-prompt-file "\$GY\.role" "\$\(cat "\$GY\.request"\)"$/;
  const prefix = (cli: string) => ['node', cli, 'watch', 'GY-69', '4', '--'];
  // The short line names only fixed short paths, so it stays under the bound whatever TMPDIR is; it writes no file.
  const short = launchCommand('claude', args('/w'), { stem: '/w/.graphyard/launch/engineering-claude-1', role: '/w/r', request: '/w/q' }, prefix('/g.mjs'));
  assert.match(short, shape); assert.equal(typedRuntime(short), short.replace(/^GY=\S+; /, ''));
  const checkout = join(directory, 'x'.repeat(200), 'assigned');
  const long = launchCommand('claude', args(checkout), writeLaunchFiles(checkout, 'engineering-claude-1', { role: 'r', request: 'Implement GY-69' }), prefix(launcher));
  assert.match(long, /; \. "\$GY\.launch"$/, 'the long line sources its runtime words');
  assert.doesNotMatch(long, shape);
  assert.match(typedRuntime(long), shape, 'the sourced runtime line has the same shape the short line types');
});

test('unit:start-bound-reads-the-pane — before a start is declared failed the launcher reads the pane: a runtime starting at the bound is given until the ceiling and reported started at 45 s, one that never starts is refused with the pane\'s last line', async () => {
  const directory = await temporaryDirectory('launch-start');
  assert.equal(agentStartTimeoutMs, 60_000); assert.equal(agentStartCeilingMs, 120_000);
  // Ready at 45 s: the process exists under the pane from 2 s (Herdr reports the kind, state unknown) with nothing of it drawn yet, interactive at 45 s.
  const slow = new FakePane(elapsed => elapsed < 2_000 ? { screen: `${echoLine}\n` } : elapsed < 45_000 ? { agent: { agent: 'claude', agent_status: 'unknown' }, screen: `${echoLine}\n` } : readyAtOnce());
  const started = await startAgentSession('produce-a', 'claude', 'w1V:pR6', producerArgs, 'Produce evidence', slow.run, { directory, ...slow.bounds() });
  assert.ok(started.started.waitedMs >= 45_000 && started.started.waitedMs < 46_000, `reported started after ${started.started.waitedMs} ms`);
  assert.equal(started.started.extended, 'the claude runtime process exists under the pane, Herdr reports it unknown at 30 s; waiting up to 120 s', 'the launch says why it waited past the bound');
  assert.equal(started.started.detail, 'Herdr reports the claude runtime idle'); assert.equal(slow.renamed, 'produce-a');
  // The case the producers died in: Claude Code is on screen, its spinner over the request it is
  // already working on, while Herdr reports the pane's runtime `unknown` — a live session, adopted
  // at once rather than closed at the bound.
  const spinning = new FakePane(() => ({ agent: { agent: 'claude', agent_status: 'unknown' }, screen: `${echoLine}\n\n❯ Produce trusted evidence for GY-121\n\n∙ Crunching… (esc to interrupt)\n` }));
  const adopted = await startAgentSession('produce-a', 'claude', 'w1V:pR6', producerArgs, 'Produce trusted evidence for GY-121', spinning.run, { directory, ...spinning.bounds() });
  assert.equal(adopted.started.detail, 'the claude runtime is on screen while Herdr reports it unknown'); assert.equal(adopted.started.waitedMs, 0); assert.equal(spinning.renamed, 'produce-a');
  // A runtime still to be prompted is ready only when Herdr reports it idle: its screen alone keeps it starting.
  const pasteKind = new FakePane(elapsed => ({ agent: { agent: 'muse', agent_status: elapsed < 40_000 ? 'unknown' : 'idle' }, screen: 'muse ready\n' }));
  assert.match((await awaitRuntimeStart('w1V:pR6', 'muse', 'muse', pasteKind.run, { ...pasteKind.bounds(), readyStates: ['idle', 'done'] })).extended!, /^the muse runtime process exists under the pane, Herdr reports it unknown at 30 s/);
  // The banner alone, before Herdr classifies the pane, is a runtime starting too.
  const banner = new FakePane(elapsed => elapsed < 40_000 ? { screen: ' ▐▛███▛█   Claude Code v2.1.278\n▝▜██████▀  Fable 5.1 · Claude Max\n' } : readyAtOnce());
  assert.match((await awaitRuntimeStart('w1V:pR6', 'claude', 'GY=/s; claude', banner.run, banner.bounds())).extended!, /^the claude banner is on screen at 30 s/);
  // A runtime at work on its request has started: no wait past the first sighting. One blocked
  // before it is ready sits at a dialog no launcher answers, and is refused at once naming the
  // dialog: Claude Code's folder-trust menu is a workspace-trust prompt by its options (GY-1561).
  for (const status of ['working', 'done', 'idle']) {
    const quick = new FakePane(() => ({ ...readyAtOnce(), agent: { agent: 'claude', agent_status: status } }));
    assert.equal((await awaitRuntimeStart('w1V:pR6', 'claude', 'GY=/s; claude', quick.run, quick.bounds())).waitedMs, 0, status);
  }
  const dialog = new FakePane(() => ({ agent: { agent: 'claude', agent_status: 'blocked' }, screen: ' ❯ No, exit\n   Yes, I trust this folder\n' }));
  const blocked = await caught(awaitRuntimeStart('w1V:pR6', 'claude', 'GY=/s; claude', dialog.run, dialog.bounds()), SessionStartError);
  assert.equal(blocked.startCase, 'awaiting consent'); assert.match(blocked.message, /^the claude runtime stopped at a workspace-trust prompt in pane w1V:pR6 .*"❯ No, exit \/ Yes, I trust this folder"$/); assert.equal(blocked.waitedMs, 0);
  const unknown = new FakePane(() => ({ agent: { agent: 'claude', agent_status: 'blocked' }, screen: ' Continue?\n ❯ 1. Yes\n   2. No\n' }));
  const named = await caught(awaitRuntimeStart('w1V:pR6', 'claude', 'GY=/s; claude', unknown.run, unknown.bounds()), SessionStartError);
  assert.equal(named.startCase, 'blocked'); assert.equal(named.message, 'the claude runtime is blocked before it is ready in pane w1V:pR6 (Herdr reports it blocked on a dialog the launcher does not recognise: "Continue? / ❯ 1. Yes / 2. No"); the pane last showed: "2. No"'); assert.equal(named.waitedMs, 0);

  // Never starts: the command is still echoing at 30 s. The refusal names the case and the pane's last line, not Herdr's agent_not_found.
  const echoing = new FakePane(() => ({ screen: `Last login: Mon Sep 22 05:27:00 2026\n${echoLine}\n` }));
  const refusal = await caught(startAgentSession('produce-a', 'claude', 'w1V:pR6', producerArgs, 'Produce evidence', echoing.run, { directory, ...echoing.bounds() }), SessionStartError);
  assert.equal(refusal.startCase, 'never started'); assert.equal(refusal.pane, 'w1V:pR6'); assert.equal(refusal.screen, echoLine);
  assert.equal(refusal.message, `the claude runtime never started within 30 s in pane w1V:pR6 (command still echoing); the pane last showed: "${echoLine}"`);
  assert.equal(refusal.message.includes('not found'), false);
  assert.ok(echoing.now - clock >= 30_000 && echoing.now - clock < 31_000, `refused at ${echoing.now - clock} ms, not later`);
  assert.equal(echoing.renamed, null, 'a refused start takes no name');
  // The runtime's own error is the last line; the line is bounded.
  const missing = new FakePane(() => ({ screen: `${echoLine}\nzsh: command not found: claude\n\nvish@host ~/code/project ❯ \n` }));
  await assert.rejects(awaitRuntimeStart('w1V:pR6', 'claude', 'GY=/s; claude', missing.run, missing.bounds()), { message: 'the claude runtime never started within 30 s in pane w1V:pR6 (no runtime under the pane); the pane last showed: "vish@host ~/code/project ❯"' });
  assert.equal(paneLastLine(`x\n${'y'.repeat(300)}\n\n`).length, 201); assert.equal(paneLastLine(null), '');
  const stranger = new FakePane(() => ({ agent: { agent: 'codex', agent_status: 'idle' }, screen: 'OpenAI Codex\n' }));
  await assert.rejects(awaitRuntimeStart('w1V:pR6', 'claude', 'GY=/s; claude', stranger.run, stranger.bounds()), /never started within 30 s in pane w1V:pR6 \(the pane holds codex, not claude\)/);
  // Starting at the bound but never ready: refused at the ceiling as still starting, with the last line.
  const stuck = new FakePane(() => ({ agent: { agent: 'claude', agent_status: 'unknown' }, screen: `${echoLine}\n` }));
  const ceiling = await caught(awaitRuntimeStart('w1V:pR6', 'claude', 'GY=/s; claude', stuck.run, stuck.bounds()), SessionStartError);
  assert.equal(ceiling.startCase, 'still starting'); assert.equal(ceiling.message, `the claude runtime was still starting after 120 s in pane w1V:pR6 (the claude runtime process exists under the pane, Herdr reports it unknown); the pane last showed: "${echoLine}"`);
  assert.ok(stuck.now - clock >= 120_000 && stuck.now - clock < 121_000);
  // A shorter bound for a caller that asks for one; the ceiling never falls below it.
  const brief = new FakePane(() => ({ screen: '' }));
  await assert.rejects(awaitRuntimeStart('w1V:pR6', 'claude', 'GY=/s; claude', brief.run, { ...brief.bounds(), timeoutMs: 5_000, ceilingMs: 1_000 }), /never started within 5 s in pane w1V:pR6 \(no runtime under the pane\); the pane showed nothing/);
  assert.ok(brief.now - clock >= 5_000 && brief.now - clock < 6_000);
  assert.ok(echoing.calls.some(call => call[0] === 'pane' && call[1] === 'read' && call[2] === 'w1V:pR6' && call.includes('recent-unwrapped')), 'the pane is read, unwrapped');
});

test('integration:launch-refusal-names-the-screen — a producer launch refused at start is recorded by the dispatcher with the pane\'s last non-empty line, not the CLI\'s JSON error', async () => {
  const { root } = await installed();
  const config = await loadMasterConfig(root);
  const item = requested();
  const pane = new FakePane(() => ({ screen: `Last login: Mon Sep 22 05:27:00 2026\n${echoLine}\n` }));
  const closed: string[] = [], fleet = registryFixture(config.hostId!, ['claude'], ['producer']);
  const run = (command: string, args: string[]) => { if (args[0] === 'pane' && args[1] === 'close') closed.push(args[2]); return pane.run(command, args); };
  const effects: DispatchEffects = {
    snapshot: async () => ({ work: [item], now: new Date().toISOString() }), agents: () => [], credentials: async () => ({ 'claude-producer': { available: true, reason: null } }),
    reconcileReviews: async () => ({ reviews: [] }), reconcileProducers: async () => ({ producers: (await readProducerLedger(root)).producers }),
    launchReview: async () => { throw new Error('no reviewer in this test'); },
    launchProducer: (work, request, profile, agents, observedAt) => launchProducer(root, work, request, profile, agents, observedAt, { run, start: pane.bounds(), probe: fleet.probe }),
    persist: async () => {},
  };
  const cursor = emptyDispatchCursor(config);
  const tick = await runDispatchTick(config, cursor, effects, () => pane.now);
  const refused = tick.refused.filter(entry => entry.kind === 'producer');
  assert.ok(refused.length >= 1, 'the producer launch was refused');
  for (const failure of refused) {
    // The launch failure records that its pane was closed (GY-413); the stored reason is bounded.
    assert.equal(failure.reason, bounded(`the claude runtime never started within 30 s in pane w1V:pR6 (no runtime under the pane); the pane last showed: "${echoLine}"; its Herdr pane w1V:pR6 was closed`, dispatchFailureReasonLimit));
    assert.equal(failure.reason.includes('not found'), false, 'Herdr\'s agent_not_found never reaches the record');
    assert.deepEqual(cursor.failures[failure.requestId].reason, failure.reason, 'the dispatcher\'s failure record carries the same reason');
  }
  assert.ok(closed.includes('w1V:pR6'), 'the tab of a refused start is closed');
  assert.equal((await readProducerLedger(root)).producers.length, 0, 'no session was recorded');
});

// From Cursor CLI 2026.09.23, `cursor` is only the IDE's launcher and `cursor-agent` run
// interactively prints "Error: No Cursor IDE installation found. Use 'cursor agent' or 'agent' to
// run the agent." and exits; every Cursor launch then waited out the 120 s start ceiling (GY-976).

test('unit:cursor-launch-uses-agent — a cursor profile launches, logs in and smoke-tests through `agent`, with CURSOR_CONFIG_DIR and the model flag unchanged', async () => {
  assert.equal(launchProgram('cursor'), 'agent');
  assert.equal(launchProgram('claude'), 'claude', 'every other runtime still starts under its own name');

  // A local profile on a Cursor account home: the home on CURSOR_CONFIG_DIR and, because
  // cursor-agent reads its sign-in from `$XDG_CONFIG_HOME/cursor/auth.json`, on XDG_CONFIG_HOME
  // too (GY-3329); the operator's model flag kept, the no-approval recipe added, and the typed
  // command starting `agent`.
  const launch = accountLaunch({ kind: 'cursor', approvals: 'auto', agentArgs: ['--model', 'gpt-5.4'], environment: {} }, { name: 'cursor-a', kind: 'cursor', home: '/home/operator/.graphyard/environments/cursor-a' });
  assert.equal(launch.kind, 'cursor');
  assert.equal(launch.environment.CURSOR_CONFIG_DIR, '/home/operator/.graphyard/environments/cursor-a');
  assert.equal(launch.environment.XDG_CONFIG_HOME, '/home/operator/.graphyard/environments/cursor-a', 'the account home is the XDG config home the sign-in is read from');
  assert.deepEqual(launch.args, ['--force', '--trust', '--model', 'gpt-5.4']);
  const directory = await temporaryDirectory('cursor-launch');
  const files = writeLaunchFiles(directory, 'graphyard-cursor-1', { request: 'Implement GY-976' });
  assert.equal(launchCommand('cursor', launch.args, files), `GY=${files.stem}; agent --force --trust --model gpt-5.4 "$(cat "$GY.request")"`);

  // A registry Cursor account: the registry contract's home variable and model flag, unchanged.
  const contract = proposedRuntimes.find(runtime => runtime.name === 'cursor')!.launch;
  assert.equal(contract.homeVariable, 'CURSOR_CONFIG_DIR');
  assert.equal(contract.modelFlag, '--model');
  assert.equal(contract.login, 'CURSOR_CONFIG_DIR={home} XDG_CONFIG_HOME={home} agent login');
  const args = registryLaunchArgs({ fleet: { contract, policy: null, modelId: 'claude-sonnet-5' } } as unknown as FleetLaunchAccount);
  assert.equal(launchCommand('cursor', args, files), `GY=${files.stem}; agent --model claude-sonnet-5 "$(cat "$GY.request")"`);

  // Detection, the connect card's login and its smoke prompt all run `agent` too.
  assert.equal(knownRuntimes.find(runtime => runtime.kind === 'cursor')!.program, 'agent');
  const card = connectProvider('cursor')!;
  assert.equal(card.login!.command, 'agent');
  assert.equal(card.login!.envVariable, 'CURSOR_CONFIG_DIR');
  assert.deepEqual([card.smoke.command, card.smoke.args[0], card.smoke.envVariable], ['agent', '-p', 'CURSOR_CONFIG_DIR']);
});

/** The pane after `cursor-agent` refused to run and handed the terminal back, as Herdr read it on 2026-09-30. */
const cursorCommand = 'GY=/w/.graphyard/launch/graphyard-cursor-1; cursor-agent --force --trust "$(cat "$GY.request")"';
const exitedScreen = [
  'vish@vishrog GY-976-1 ❯ previous output',
  `vish@vishrog GY-976-1 ❯ ${cursorCommand}`,
  "Error: No Cursor IDE installation found. Use 'cursor agent' or 'agent' to run the agent.",
  'Or, install Cursor at https://cursor.com/download',
  'vish@vishrog GY-976-1 ❯',
].join('\n');

/** A Herdr pane on a virtual clock: `screen` read back, no agent under it, and `foreground` as the pane's foreground process group. */
function exitedPane(screen: string, foreground: number | null) {
  let now = Date.parse('2026-09-30T15:00:00.000Z');
  const calls: string[][] = [];
  const run = (_command: string, args: string[]) => {
    calls.push(args);
    const json = (result: unknown) => JSON.stringify({ result });
    if (args[0] === 'pane' && args[1] === 'read') return screen;
    if (args[0] === 'pane' && args[1] === 'process-info') return foreground === null ? json({}) : json({ process_info: { pane_id: args[3], shell_pid: 4100, foreground_process_group_id: foreground, foreground_processes: [] } });
    if (args[0] === 'agent' && args[1] === 'get') throw Object.assign(new Error('agent_not_found'), { stderr: '{"error":{"code":"agent_not_found"}}' });
    return json({});
  };
  return { run, calls, bounds: { clock: () => now, wait: (ms: number) => { now += ms; } } };
}

test('unit:runtime-exit-at-start-fails-fast — a runtime that exits back to the shell before it is ready fails the launch at once with the lines it printed', async () => {
  assert.deepEqual(outputAfterCommand(exitedScreen, cursorCommand), ["Error: No Cursor IDE installation found. Use 'cursor agent' or 'agent' to run the agent.", 'Or, install Cursor at https://cursor.com/download'], 'the new prompt is not the runtime\'s output');
  assert.equal(outputAfterCommand(`vish@vishrog GY-976-1 ❯ ${cursorCommand}`, cursorCommand), null, 'nothing printed below the command yet');
  assert.equal(outputAfterCommand('vish@vishrog GY-976-1 ❯', cursorCommand), null, 'the command is not on screen');

  // The shell holds the foreground (group = shell pid 4100): refused on the first poll, with the
  // runtime's own words, not after the 60 s bound or the 120 s ceiling.
  const exited = exitedPane(exitedScreen, 4100);
  const error = await awaitRuntimeStart('w1V:pC1', 'cursor', cursorCommand, exited.run, exited.bounds).then(() => null, (caught: unknown) => caught);
  assert.ok(error instanceof SessionStartError, String(error));
  assert.equal(error.startCase, 'exited');
  assert.equal(error.waitedMs, 0);
  assert.match(error.message, /^the cursor runtime exited back to the shell in pane w1V:pC1 before it was ready; it last printed: "Error: No Cursor IDE installation found\. .* \| Or, install Cursor at https:\/\/cursor\.com\/download"$/);
  assert.match(error.screen, /No Cursor IDE installation found/);

  // Through the launcher itself: the failed start is logged at once, naming the case.
  const directory = await temporaryDirectory('cursor-exit');
  const launched = exitedPane('', 4100), lines: string[] = [];
  let typed = '';
  const run = (bin: string, args: string[]) => {
    if (args[0] === 'pane' && args[1] === 'run') { typed = args[3]; return '{}'; }
    if (args[0] === 'pane' && args[1] === 'read') return exitedScreen.replace(cursorCommand, typed);
    return launched.run(bin, args);
  };
  await assert.rejects(startAgentSession('graphyard-cursor-1', 'cursor', 'w1V:pC1', ['--force', '--trust'], 'Implement GY-976', run, { directory, confinement: false, ...launched.bounds, log: line => lines.push(line) }),
    (caught: unknown) => caught instanceof SessionStartError && caught.startCase === 'exited' && caught.waitedMs === 0);
  assert.match(typed, /; agent --force --trust /);
  assert.deepEqual(lines, ['mainworks: graphyard-cursor-1 (cursor) in pane w1V:pC1: start failed after 0.0 s (exited; bound 60 s)']);

  // A runtime still running in the foreground, printing below its command, is not an exit, nor is
  // a pane whose process information Herdr cannot give: both are left to the start bound as before
  // (the Cursor refusal names "Cursor", which reads as its banner, so the bound is the ceiling —
  // the 120 s every Cursor launch waited out before this).
  for (const foreground of [5200, null]) {
    const running = exitedPane(exitedScreen, foreground);
    await assert.rejects(awaitRuntimeStart('w1V:pC1', 'cursor', cursorCommand, running.run, { ...running.bounds, timeoutMs: 5_000, ceilingMs: 8_000 }),
      (caught: unknown) => caught instanceof SessionStartError && caught.startCase === 'still starting' && caught.waitedMs >= 8_000, String(foreground));
  }
});

// GY-3034 AC-1, proof unit:launch-delivery: every runtime with a recipe takes its first request on
// its command line through its adapter's request contract, its role file where its adapter names
// one, and its adapter's program; Claude Code's adapter names the session id it will resume.
test('unit:launch-delivery — each runtime launches with its request, role file and program from its adapter', async () => {
  const directory = await temporaryDirectory('adapter-delivery');
  const files = writeLaunchFiles(directory, 'session', { role: 'Role', request: 'Implement GY-1' });
  for (const adapter of runtimeAdapters().filter(entry => entry.recipe)) {
    assert.equal(launchDelivery(adapter.kind), 'request', `${adapter.kind} takes its request on its command line`);
    const command = launchCommand(adapter.kind, [], files);
    assert.ok(command.includes(`${launchProgram(adapter.kind)} `), `${adapter.kind} starts its adapter program`);
    assert.ok(command.endsWith(adapter.request!('"$(cat "$GY.request")"')), `${adapter.kind} places the request by its adapter contract: ${command}`);
    assert.equal(command.includes('--append-system-prompt-file "$GY.role"'), !!adapter.role, `${adapter.kind} loads the role file only where its adapter names how`);
  }
});
