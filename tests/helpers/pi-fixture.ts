import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FleetClient, FleetSelection } from '../../src/fleet.js';
import type { Principal } from '../../src/model.js';
import { masterConfigSchema } from '../../src/master/profiles.js';
import { applyRegistryMutation } from '../../src/model-boundary/registry.js';
import { chooseSession, emptyRegistry, endRegistrySession, foldObservations, proposedRuntimes, supersededByRequest, type AgentRegistry, type FleetRoleName, type FleetSession, type RegistryMutation } from '../../src/model/registry.js';
import { apiOk } from './api.js';
import { patchEnv } from './env.js';
import { temporaryDirectory } from './temp-dirs.js';

export type PiAccountSpec = { name: string; home: string | null; key?: { file: string; variable: string }; enabled?: boolean; maxSessions?: number | null };
export type PiRegistryOptions = {
  host: string; accounts?: PiAccountSpec[]; model?: { name: string; id: string }; role?: FleetRoleName; roleAccounts?: string[]; concurrency?: number;
  binDir?: string; pathEnv?: string; reason?: string; extraRuntimes?: string[]; extraModels?: { name: string; id: string }[];
  extraAccounts?: { name: string; runtime: string; model: string; credential: { host: string; home: string | null } }[];
};
export type PiHomeOptions = { dir?: string; label?: string; authKey?: string | null; keyFile?: string | null; silent?: boolean };
export type PiStubOptions = {
  binDir?: string; name?: string; expectedKey?: string | 'any' | null; requireAuthFile?: boolean;
  providerModel?: [string, string]; mode?: 'ok' | 'exhausted' | 'submit'; model?: string; record?: boolean; emitSession?: boolean; patchPath?: boolean;
};

export function piRuntime(binDir?: string, pathEnv?: string) {
  const pi = structuredClone(proposedRuntimes.find(entry => entry.name === 'pi')!);
  return binDir ? { ...pi, launch: { ...pi.launch, environment: { ...pi.launch.environment, PATH: pathEnv ?? `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}` } } } : pi;
}

export function piRegistryApply(options: PiRegistryOptions) {
  const model = options.model ?? { name: 'pi-glm-5.4', id: 'zai/glm-5.4' };
  const piAccounts = (options.accounts ?? []).map(({ name, home, key, enabled, maxSessions }) => ({
    ...(enabled !== undefined ? { enabled } : {}), ...(maxSessions !== undefined ? { maxSessions } : {}),
    name, runtime: 'pi', model: model.name, credential: { host: options.host, home, ...(key ? { key } : {}) },
  }));
  const extraRuntimes = (options.extraRuntimes ?? []).map(name => structuredClone(proposedRuntimes.find(entry => entry.name === name)!));
  const accounts = [...(options.extraAccounts ?? []), ...piAccounts];
  const roleAccounts = options.roleAccounts ?? accounts.map(account => account.name);
  return {
    runtimes: [...extraRuntimes, piRuntime(options.binDir, options.pathEnv)], models: [...(options.extraModels ?? []), model], accounts,
    roles: options.role === undefined && !accounts.length ? [] : [{ name: options.role ?? 'worker', accounts: roleAccounts, concurrency: options.concurrency ?? 1 }],
    reason: options.reason ?? 'pi fixture',
  };
}

export function piRegistry(options: PiRegistryOptions, at = '2026-11-25T06:00:00Z'): AgentRegistry {
  return applyRegistryMutation(emptyRegistry(), 'apply', piRegistryApply(options), { actor: 'operator', at }).registry;
}

export function piMemoryRegistry(host: string, initial?: Omit<PiRegistryOptions, 'host'>) {
  let registry: AgentRegistry = emptyRegistry();
  const ledger: { kind: string; change: unknown; registry: AgentRegistry }[] = [];
  const at = () => new Date().toISOString();
  const append = (kind: string, change: unknown) => ledger.push({ kind, change: structuredClone(change), registry: structuredClone(registry) });
  const mutate = (kind: RegistryMutation, input: unknown) => { registry = applyRegistryMutation(registry, kind, input, { actor: 'operator', at: at() }).registry; append(kind, input); return registry.revision; };
  if (initial) mutate('apply', piRegistryApply({ host, ...initial }));
  const client: FleetClient = {
    document: async () => structuredClone(registry),
    observe: async request => { foldObservations(registry, request, { actor: 'coordinator', at: at() }); },
    select: async request => {
      for (const superseded of supersededByRequest(registry, request)) Object.assign(superseded, { endedAt: at(), endReason: 'superseded' });
      foldObservations(registry, request, { actor: 'coordinator', at: at() });
      const choice = chooseSession(registry, request, Date.now());
      if (!choice.account) { append('refused', { reason: choice.reason }); return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision } satisfies FleetSelection; }
      const session: FleetSession = { id: crypto.randomUUID(), role: request.role, account: choice.account.name, runtime: choice.runtime.name, model: choice.model.name, host, work: request.work, principal: request.principal, group: request.group, selectedAt: at(), selectedBy: 'coordinator', reason: choice.reason, skipped: choice.skipped, endedAt: null, endReason: null };
      registry.sessions.push(session); registry.revision++; append('selected', { session });
      return { selected: true, reason: choice.reason, skipped: choice.skipped, session, account: choice.account, runtime: choice.runtime, model: choice.model, policy: choice.policy, revision: registry.revision };
    },
    end: async (id, reason, outcome) => {
      const session = registry.sessions.find(entry => entry.id === id);
      if (session && endRegistrySession(registry, session, reason, outcome, at())) { registry.revision++; append('session-ended', { session: id, reason, outcome }); }
    },
  };
  return { client, mutate, ledger, current: () => registry };
}

export async function piHome(options: PiHomeOptions = {}): Promise<string> {
  const dir = options.dir ?? await temporaryDirectory(options.label ?? 'pi-home');
  await mkdir(dir, { recursive: true });
  if (options.authKey === null) await writeFile(join(dir, 'auth.json'), '{}');
  else if (typeof options.authKey === 'string') await writeFile(join(dir, 'auth.json'), JSON.stringify({ zai: { type: 'api_key', key: options.authKey } }), { mode: 0o600 });
  if (typeof options.keyFile === 'string') await writeFile(join(dir, 'zai.key'), `${options.keyFile}\n`, { mode: 0o600 });
  if (options.silent) await writeFile(join(dir, 'silent'), '');
  return dir;
}

export async function writePiStub(options: PiStubOptions = {}) {
  const binDir = options.binDir ?? await temporaryDirectory('pi-bin'), command = join(binDir, options.name ?? 'pi'), record = options.record ? join(binDir, 'launched.jsonl') : null;
  await mkdir(binDir, { recursive: true });
  const keyCheck = options.expectedKey === 'any' ? '!process.env.ZAI_API_KEY' : typeof options.expectedKey === 'string' ? `process.env.ZAI_API_KEY !== ${JSON.stringify(options.expectedKey)}` : 'false';
  const authCheck = (options.requireAuthFile ?? true) ? "!dir || !fs.existsSync(dir + '/auth.json')" : 'false';
  const providerCheck = options.providerModel ? `if (!line.includes(${JSON.stringify(` --provider ${options.providerModel[0]} --model ${options.providerModel[1]} `)})) { console.error('Model not found: ' + args.join(' ')); process.exit(1); }` : '';
  const mode = options.mode ?? 'ok', model = options.model ?? 'glm-5.4';
  const okLines = [
    options.emitSession ? `if (smoke) out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }], model: ${JSON.stringify(model)} } });` : `out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }], model: ${JSON.stringify(model)} } });`,
    options.emitSession ? `out({ type: 'agent_settled' });` : '',
    `process.exit(0);`,
  ].filter(Boolean).join('\n');
  const modeTail = mode === 'exhausted'
    ? `console.error('Error: 429: {"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-11-28 21:00:00"}');\nprocess.exit(1);`
    : mode === 'submit'
      ? `if (smoke) {\n${okLines}\n}
const [, key, epoch] = /complete (GY-\\d+) (\\d+) --head/.exec(args.join(' ')) ?? [];
fs.writeFileSync('change.txt', 'built by pi\\n');
execFileSync('git', ['add', 'change.txt']);
execFileSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@example.invalid', 'commit', '-qm', 'pi work']);
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const response = await fetch(process.env.GRAPHYARD_URL + '/api/work/' + key + '/submit', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + process.env.GRAPHYARD_TOKEN, 'Content-Type': 'application/json', 'Idempotency-Key': key + ':' + epoch },
  body: JSON.stringify({ epoch: Number(epoch), head }),
});
console.log('submitted ' + head + ' ' + response.status);`
      : okLines;
  const body = `#!${process.execPath}
import fs from 'node:fs'; import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2), line = ' ' + args.join(' ') + ' ', dir = process.env.PI_CODING_AGENT_DIR ?? '', smoke = args.at(-1) === 'Reply with the single word OK.' || line.includes('Reply with the single word OK.');
${record ? `fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ home: dir, smoke, key: process.env.ZAI_API_KEY ?? null }) + '\\n');` : ''}
const out = value => process.stdout.write(JSON.stringify(value) + '\\n');
${options.emitSession ? "out({ type: 'session', id: 's' });" : ''}
if (${authCheck} || ${keyCheck}) { process.stderr.write('No API key found for zai.\\n\\nUse /login to log into a provider.\\n'); process.exit(1); }
${providerCheck}
${modeTail}
`;
  await writeFile(command, body, { mode: 0o755 }); await chmod(command, 0o755);
  const restore = options.patchPath ? patchEnv({ PATH: `${binDir}${delimiter}${process.env.PATH}` }) : () => {};
  const runs = async () => record ? (await readFile(record, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { binDir, command, record, restore, runs };
}

export async function writePiScenarioStub(dir: string): Promise<string> {
  const script = join(dir, 'fake-pi.mjs');
  await writeFile(script, `import { readFileSync, writeFileSync } from 'node:fs';
const [scenarioFile, ...args] = process.argv.slice(2), raw = JSON.parse(readFileSync(scenarioFile, 'utf8')), steps = Array.isArray(raw) ? raw.map(line => ({ line })) : raw.steps;
if (!Array.isArray(raw) && raw.argsFile) writeFileSync(raw.argsFile, JSON.stringify({ args, cwd: process.cwd(), stdinTTY: !!process.stdin.isTTY, env: Object.keys(process.env).filter(name => /^(GRAPHYARD_|HERDR_|FAKE_)/.test(name)) }));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
for (const step of steps) { if (step.delay) await sleep(step.delay); if (step.line !== undefined) process.stdout.write((typeof step.line === 'string' ? step.line : JSON.stringify(step.line)) + '\\n'); if (step.stderr) process.stderr.write(step.stderr); if (step.hang) { setInterval(() => {}, 1000); await new Promise(() => {}); } if (step.exit !== undefined) process.exit(step.exit); }
`);
  return script;
}

export async function writePiExtensionStub(dir: string) {
  const tsx = import.meta.resolve('tsx');
  const script = join(dir, 'fake-pi.mjs'), wrapper = join(dir, 'pi-fake'), scenario = join(dir, 'scenario.json'), bin = join(dir, 'bin');
  await writeFile(script, `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const args = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(process.env.FAKE_PI_SCENARIO, 'utf8'));
const git = (...words) => { try { return execFileSync('git', words, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
const clone = process.cwd() + '/checkout';
writeFileSync(process.env.FAKE_PI_SCENARIO + '.launched', JSON.stringify({ args, cwd: process.cwd(), role: process.env.GRAPHYARD_PI_ROLE ?? null, tokenFile: process.env.GRAPHYARD_TOKEN_FILE ?? null,
  clone: existsSync(clone + '/README.md') ? { remotes: git('-C', clone, 'remote'), branch: git('-C', clone, 'symbolic-ref', '-q', 'HEAD'), toplevel: git('-C', clone, 'rev-parse', '--show-toplevel') } : null }));
const out = record => process.stdout.write(JSON.stringify(record) + '\\n');
const tools = new Map(), handlers = {};
(await import(pathToFileURL(args[args.indexOf('--extension') + 1]).href)).default({ registerTool: tool => tools.set(tool.name, tool), on: (event, handler) => (handlers[event] ??= []).push(handler) });
const sections = {};
for (const handler of handlers.before_agent_start ?? []) await handler({ prompt: args.at(-1), systemPromptOptions: { sections } }, { cwd: process.cwd() });
out({ type: 'session', version: 3, id: 'fake', cwd: process.cwd() });
out({ type: 'message_end', message: { role: 'system', content: [{ type: 'text', text: Object.values(sections).join('\\n') }] } });
let n = 0;
for (const call of scenario.calls) {
  const id = 'call-' + ++n;
  out({ type: 'tool_execution_start', toolCallId: id, toolName: call.tool, args: call.input });
  let result, isError = false;
  const blocked = (await Promise.all((handlers.tool_call ?? []).map(handler => handler({ toolName: call.tool, toolCallId: id, input: call.input }, { cwd: process.cwd() })))).find(answer => answer?.block);
  if (blocked) { result = { content: [{ type: 'text', text: blocked.reason }], details: {} }; isError = true; }
  else if (!tools.has(call.tool)) { result = { content: [{ type: 'text', text: 'ran' }], details: {} }; }
  else try { result = await tools.get(call.tool).execute(id, call.input); } catch (error) { result = { content: [{ type: 'text', text: error.message }], details: {} }; isError = true; }
  out({ type: 'tool_execution_end', toolCallId: id, toolName: call.tool, result, isError });
}
out({ type: 'agent_end', messages: [], willRetry: false });
out({ type: 'agent_settled' });
`);
  const wrapperBody = `#!/bin/sh\nFAKE_PI_SCENARIO='${scenario}' exec '${process.execPath}' --import '${tsx}' '${script}' "$@"\n`;
  await writeFile(wrapper, wrapperBody, { mode: 0o755 }); await chmod(wrapper, 0o755);
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'pi'), wrapperBody, { mode: 0o755 }); await chmod(join(bin, 'pi'), 0o755);
  return { script, wrapper, bin, scenario };
}

export const piE2eCredentials = ([{ id: 'e2e-operator', role: 'admin', sessionKind: 'human' }, { id: 'e2e-coord', role: 'coordinator', sessionKind: 'ai' }] satisfies Principal[]).map(p => ({ ...p, token: `e2e-${p.id}-${'x'.repeat(32)}` }));

export async function piE2eCheckClient(base: string, url: string) {
  const [operator, coordinator] = piE2eCredentials, apiCall = (bearer: string, path: string, body?: unknown) => apiOk(url, bearer, path, { body });
  const credentialFile = join(base, 'coordinator.token');
  await writeFile(credentialFile, `${coordinator.token}\n`, { mode: 0o600 });
  const cfg = masterConfigSchema.parse({ version: 1, url, credentialFile, cliPath: fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url)), repository: 'owner/e2e-pi-key', baseBranch: 'main', githubAppId: 1234, hostId: 'e2e-host', masterAgentName: 'graphyard-master-e2e', workers: [] });
  return { cfg, apply: (body: unknown) => apiCall(operator.token, 'agent-registry/apply', body), read: (path: string) => apiCall(coordinator.token, path), checkApi: { read: (path: string) => apiCall(coordinator.token, path), write: (path: string, data: unknown) => apiCall(coordinator.token, path, data) } };
}
