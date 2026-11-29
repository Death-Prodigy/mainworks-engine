import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { adoptConversation, assertConversationRuntime, captureConversation, conversationArgs, continuationContext, mainworksInput, masterInputs, masterRecords, type Conversation } from '../src/master/conversation.js';
import { emptyDaemonState, emptyMasterSession, readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import { masterConfigSchema } from '../src/master/profiles.js';

test('unit:master-session-resumes — native forms name the current conversation; unsupported master runtimes refuse', () => {
  assert.deepEqual(conversationArgs('claude', 'current', true), ['--resume', 'current']);
  assert.deepEqual(conversationArgs('codex', 'current', true), ['resume', 'current']);
  for (const kind of ['claude', 'codex']) assert.doesNotThrow(() => assertConversationRuntime(kind));
  for (const kind of ['cursor', 'opencode', 'pi', 'custom']) assert.throws(() => assertConversationRuntime(kind), /unsupported.*previous conversation is retained/);
});

test('unit:master-session-resumes — native event metadata distinguishes person inputs, tools, partials, finals and recorded deliveries', async () => {
  const root = await temporaryDirectory('master-events');
  const launch = randomUUID(), origins = masterInputs(root, launch);
  const automated = await mainworksInput(origins, 'launch', 'Automated launch');
  const wake = await mainworksInput(origins, 'wake', 'Automated wake');
  const retry = await mainworksInput(origins, 'retry', 'Automated wake');
  const conversation: Conversation = { launch, runtime: 'claude', account: 'a', nativeId: 'native-a', transcript: join(root, 'source.jsonl'), record: join(masterRecords(root), 'a.jsonl'), origins, predecessor: null, supersededBy: null };
  const user = (id: string, text: unknown) => ({ type: 'user', uuid: id, message: { content: text } });
  const rows = [user('launch', automated), user('person-1', 'Keep my exact question?\nAnd this line.'),
    { type: 'assistant', message: { stop_reason: 'tool_use' } }, user('tool', [{ type: 'tool_result', content: 'Tool output' }]),
    { type: 'assistant', message: { stop_reason: null } }, user('wake', wake), user('retry', retry)];
  await writeFile(conversation.transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.equal(await captureConversation(conversation), 'Keep my exact question?\nAnd this line.');
  assert.match((await continuationContext(conversation)).handover, /Last unanswered person message: "Keep my exact question\?\\nAnd this line\."/);
  const associations = (await readFile(origins, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.event);
  assert.deepEqual(associations.map(row => row.event), ['launch', 'wake', 'retry']);
  assert.equal(await readFile(conversation.record, 'utf8'), await readFile(conversation.transcript, 'utf8'), 'the record is the full native transcript');
  await appendFile(conversation.transcript, JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn' } }) + '\n');
  assert.equal(await captureConversation(conversation), null);
  assert.match((await continuationContext(conversation)).handover, /Last unanswered person message: none$/);
  // Quoting a previous launch is a new person input, rather than a second automatic delivery.
  await appendFile(conversation.transcript, JSON.stringify(user('quoted', `Why did you send this? ${automated}`)) + '\n');
  assert.equal(await captureConversation(conversation), `Why did you send this? ${automated}`);
  // A final belongs to its response branch, not a newer user input on another branch.
  await appendFile(conversation.transcript, JSON.stringify({ type: 'assistant', uuid: 'old-final', parentUuid: 'person-1', message: { stop_reason: 'end_turn' } }) + '\n');
  assert.equal(await captureConversation(conversation), `Why did you send this? ${automated}`);
  const codex = { ...conversation, runtime: 'codex', transcript: join(root, 'codex.jsonl') };
  await writeFile(codex.transcript, [
    { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-b', item: { type: 'UserMessage', id: 'person-b', content: [{ type: 'text', text: 'New turn question' }] } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-a' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  assert.equal(await captureConversation(codex), 'New turn question');
  await appendFile(codex.transcript, '\n' + [
    { type: 'event_msg', payload: { type: 'user_message', turn_id: 'turn-c', message: 'A newer question, subsequently answered' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-c' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  assert.equal(await captureConversation(codex), 'New turn question', 'answering a newer turn does not erase an older interrupted input batch');
});

test('unit:master-session-resumes — current and superseded identities survive state replacement and daemon reload separately from allocations', async () => {
  const root = await temporaryDirectory('master-continuity-state');
  execFileSync('git', ['init', '-q', root]);
  const credentials = await temporaryDirectory('master-continuity-credentials');
  const config = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', repository: 'owner/repo', baseBranch: 'main', hostId: 'host', masterAgentName: 'test-master', credentialFile: join(credentials, 'coordinator.token'), cliPath: '/bin/graphyard', githubAppId: 1, workers: [] });
  const source = (launch: string, runtime: string): Conversation => ({ launch, runtime, account: launch, nativeId: `native-${launch}`, transcript: join(root, `${launch}.jsonl`), record: join(masterRecords(root), `${launch}.jsonl`), origins: masterInputs(root, launch), predecessor: null, supersededBy: null });
  const a = source('a', 'claude'), b = { ...source('b', 'codex'), predecessor: 'a' };
  const continuity = { current: b, predecessor: { ...a, supersededBy: b.launch } };
  const state = emptyDaemonState(config);
  state.master = { ...emptyMasterSession(), continuity, session: 'registry-allocation-b' };
  await writeDaemonState(config, state);
  const loaded = await readDaemonState(root, config);
  assert.deepEqual(loaded.master.continuity, continuity);
  assert.equal(loaded.master.session, 'registry-allocation-b');
  assert.equal(loaded.master.continuity?.current.nativeId, 'native-b');
});

test('unit:master-session-resumes — an adopted pre-upgrade Claude record imports known prompt event origins', async () => {
  const root = await temporaryDirectory('master-adopt'), home = await temporaryDirectory('master-adopt-account');
  const folder = join(home, 'projects', root.replace(/[^A-Za-z0-9]/g, '-'));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'legacy-native.jsonl'), [
    { type: 'user', uuid: 'launch', message: { content: 'Legacy launcher request' } },
    { type: 'user', uuid: 'person', message: { content: 'A person still needs an answer' } },
    { type: 'user', uuid: 'wake', message: { content: 'Legacy wake' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  await writeFile(join(folder, 'newer-unrelated.jsonl'), JSON.stringify({ type: 'user', uuid: 'other', message: { content: 'An unrelated conversation in the same account and directory' } }));
  const adopted = await adoptConversation(root, { runtime: 'claude', account: 'legacy', environment: { CLAUDE_CONFIG_DIR: home },
    prompts: [{ origin: 'launch', text: 'Legacy launcher request' }, { origin: 'wake', text: 'Legacy wake' }] });
  assert.equal(adopted.current.nativeId, 'legacy-native');
  assert.equal(await captureConversation(adopted.current), 'A person still needs an answer');
});

test('integration:master-large-transcript-wake — actual >2 GiB transcripts recover native events and retain every byte', async () => {
  const { largeTranscript } = await import('./helpers/large-transcript.js');
  const { open, rm, stat } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const bytesEqual = async (left: string, right: string) => {
    const [a, b] = await Promise.all([open(left, 'r'), open(right, 'r')]);
    const size = 256 << 10;
    const ba = Buffer.allocUnsafe(size), bb = Buffer.allocUnsafe(size);
    try {
      for (;;) {
        const [ra, rb] = await Promise.all([a.read(ba, 0, size), b.read(bb, 0, size)]);
        if (ra.bytesRead !== rb.bytesRead) return false;
        if (ra.bytesRead === 0) return true;
        if (!ba.subarray(0, ra.bytesRead).equals(bb.subarray(0, rb.bytesRead))) return false;
      }
    } finally { await Promise.all([a.close(), b.close()]); }
  };
  for (const runtime of ['claude', 'codex']) {
    const root = await temporaryDirectory('large-native-record');
    const recordsParent = dirname(masterRecords(root));
    await mkdir(recordsParent, { recursive: true });
    // Keep the native home on the same volume as master-records (as ~/.claude and ~/.local/share are)
    // so COPYFILE_FICLONE can reflink instead of materializing 2 GiB across mounts six times (GY-4219).
    const home = await temporaryDirectory('large-native-home', recordsParent);
    const folder = runtime === 'claude' ? join(home, 'projects', root.replace(/[^A-Za-z0-9]/g, '-')) : join(home, 'sessions');
    await mkdir(folder, { recursive: true });
    const transcript = join(folder, 'native.jsonl');
    const user = (id: string, text: string) => runtime === 'claude'
      ? { type: 'user', uuid: id, message: { content: text } }
      : { id, type: 'event_msg', payload: { type: 'user_message', message: text } };
    const final = runtime === 'claude' ? { type: 'assistant', uuid: 'final', parentUuid: 'answered', message: { stop_reason: 'end_turn' } }
      : { type: 'event_msg', payload: { type: 'task_complete' } };
    await largeTranscript(transcript, [
      ...(runtime === 'codex' ? [{ type: 'session_meta', payload: { id: 'native', cwd: root, timestamp: new Date().toISOString() } }] : []),
      user('launch', 'Known launch'), user('answered', 'Already answered'),
    ], [final, user('pending', 'Exact unanswered question 🦊')]);
    await assert.rejects(readFile(transcript), (error: any) => error.code === 'ERR_FS_FILE_TOO_LARGE', 'reproduce Node’s actual whole-file size limit');
    const adopted = await adoptConversation(root, { runtime, account: 'account', environment: runtime === 'claude' ? { CLAUDE_CONFIG_DIR: home } : { CODEX_HOME: home }, prompts: [{ origin: 'launch', text: 'Known launch' }] });
    assert.equal(adopted.current.nativeId, 'native');
    assert.equal(await captureConversation(adopted.current), 'Exact unanswered question 🦊');
    const record = await stat(adopted.current.record);
    assert.ok(record.size > 2 ** 31);
    assert.equal(record.mode & 0o777, 0o400);
    assert.equal(await bytesEqual(adopted.current.record, transcript), true);
    // Resolve an inherited original input from the large read-only record too.
    const successor = { ...adopted.current, transcript: join(root, 'successor.jsonl'), record: join(root, 'successor-record.jsonl'),
      inherited: { record: adopted.current.record, runtime, event: 'pending', delivery: '' } };
    await writeFile(successor.transcript, JSON.stringify(user('new', 'A newer person input')) + '\n');
    assert.equal(await captureConversation(successor), 'A newer person input');
    await appendFile(transcript, '\n' + JSON.stringify(runtime === 'claude' ? { ...final, uuid: 'pending-final', parentUuid: 'pending' } : final) + '\n');
    assert.equal(await captureConversation(adopted.current), null, 'native finals beyond the size boundary answer the pending input');
    // A record copy on a tmpfs holds every padding byte in memory: release this runtime's before the next (GY-3637).
    await Promise.all([root, home, adopted.current.record].map(path => rm(path, { recursive: true, force: true })));
  }
});

test('integration:master-large-transcript-wake — a streaming read failure preserves the retained record and retries after repair', async () => {
  const root = await temporaryDirectory('master-record-read-failure');
  const transcript = join(root, 'native.jsonl'), record = join(root, 'retained.jsonl');
  const inherited = join(root, 'predecessor.jsonl');
  const user = (uuid: string, content: string) => JSON.stringify({ type: 'user', uuid, message: { content } }) + '\n';
  const conversation: Conversation = { launch: 'launch', runtime: 'claude', account: 'account', nativeId: 'native',
    transcript, record, origins: join(root, 'origins.jsonl'), predecessor: 'previous', supersededBy: null,
    inherited: { record: inherited, runtime: 'claude', event: 'person', delivery: '' } };
  await writeFile(transcript, user('new', 'Current question'));
  await writeFile(record, 'Previously retained bytes\n', { mode: 0o400 });
  // A directory can be opened as a stream on Linux, but reading it fails asynchronously.
  await mkdir(inherited);
  await assert.rejects(captureConversation(conversation), { code: 'EISDIR' });
  assert.equal(await readFile(record, 'utf8'), 'Previously retained bytes\n');
  assert.deepEqual((await readdir(root)).sort(), ['native.jsonl', 'predecessor.jsonl', 'retained.jsonl']);
  // Repair the reference without changing the retained conversation identity.
  conversation.inherited!.record = join(inherited, 'repaired.jsonl');
  await writeFile(conversation.inherited!.record, user('person', 'Original question'));
  assert.equal(await captureConversation(conversation), 'Current question');
  assert.equal(await readFile(record, 'utf8'), await readFile(transcript, 'utf8'));
});

// GY-3633: the >2 GiB records above need a disk. A remote shard's /tmp and HOME are tmpfs counted
// against its memory cap (the records were killed there) and its /var/tmp is read-only, so this file
// names a local-only word and the trial keeps it on this machine, where the suite's tmpdir is on disk.
test('unit:master-session-resumes — the >2 GiB record file never goes to a remote shard', async () => {
  const { remoteableTestFile } = await import('../src/merge-writer/remote-shards.js');
  assert.equal(remoteableTestFile(await readFile(new URL(import.meta.url), 'utf8')), false);
});
