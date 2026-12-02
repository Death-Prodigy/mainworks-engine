import { accountCheckDiagnostics } from './account-diagnostics.js';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { MasterConfig } from '../master/profiles.js';
import { discoverHostLogins, installDirectory, probeRegistryAccount, proposeFleet, type FleetLaunchAccount } from '../fleet.js';
import { smokePiWorker } from '../runner/pi-launch.js';
import type { SmokeResult } from '../runner/pi.js';
import { seedPrices } from '../model/price-sheet.js';
import { emptyRolePolicy, quotaStates, fleetRoles, roleLimit, rolePolicy, type AgentRegistry } from '../model/registry.js';
import { unlaunchableLine, unlaunchableNext, workerAccounts } from '../master/worker-pool.js';


export interface RegistryCommandApi { read(path: string): Promise<any>; write(path: string, data: unknown): Promise<any> }
const fromFile = async (value: string) => JSON.parse(await readFile(value.slice(1), 'utf8'));
const defined = <T extends Record<string, unknown>>(value: T) => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
const number = (value: string | undefined, flag: string) => { if (value === undefined) return undefined; const parsed = Number(value); if (!Number.isFinite(parsed)) throw new Error(`${flag} takes a number`); return parsed; };

/**
 * `mainworks master registry …`: the fleet is configured in the control plane, from any host that
 * holds the coordinator credential. A `set` names the entry and only what changes; the rest of an
 * existing entry stands. Every change carries a reason and appends to the registry's history.
 */
export async function registryCommand(master: Pick<MasterConfig, 'hostId'> & Parameters<typeof smokePiWorker>[0], args: string[], api: RegistryCommandApi, options: { report?: (line: string) => void; directory?: string; home?: string; executables?: (name: string) => boolean; install?: (program: string) => string | null; smoke?: (account: FleetLaunchAccount) => Promise<SmokeResult> } = {}) {
  const [collection, action, ...rest] = args;
  if (!collection) return api.read(`agent-registry?host=${encodeURIComponent(master.hostId)}`);
  if (collection === 'history') {
    const { values } = parseArgs({ args: args.slice(1), options: { limit: { type: 'string' } }, allowPositionals: false });
    return api.read(`agent-registry/history?limit=${number(values.limit, '--limit') ?? 100}`);
  }
  if (collection === 'propose') {
    const { values } = parseArgs({ args: args.slice(1), options: { directory: { type: 'string' }, apply: { type: 'boolean' }, reason: { type: 'string' } }, allowPositionals: false });
    const current: AgentRegistry = await api.read('agent-registry/document');
    const logins = await discoverHostLogins({ directory: values.directory ?? options.directory, home: options.home, executables: options.executables });
    const proposal = proposeFleet(logins, master.hostId, current, options.install ?? installDirectory);
    const empty = !proposal.runtimes.length && !proposal.models.length && !proposal.accounts.length && !proposal.roles.length;
    const loggedOut = logins.filter(login => login.loggedIn === false);
    const report = { host: master.hostId, discovered: logins, proposal, applied: false,
      next: !logins.length ? 'No agent CLI login was found on this host; log one in (or create an isolated one with mainworks master environments --create claude --apply) and rerun'
        : empty ? `The registry already holds every login found on this host${loggedOut.length ? `; log in the rest (${loggedOut.map(login => login.login).filter(Boolean).join(' ; ')}) and rerun to add them` : ''}`
        : 'Rerun with --apply to store this proposal in the control plane; then name each model and its cost with mainworks master registry model set' };
    if (!values.apply || empty) return report;
    const applied = await api.write('agent-registry/apply', { ...proposal, reason: values.reason ?? `Setup proposal from the agent CLIs logged in on ${master.hostId}` });
    return { ...report, applied: true, attention: applied.attention, revision: applied.revision, registry: applied.registry, next: 'The registry decides every launch from now on; mainworks master registry shows each account and why any is ineligible' };
  }
  // A session the registry still counts but that nothing is running any more: a launcher killed
  // mid-flight, a host that went away. Every other end is the control plane's own doing.
  if (collection === 'session') {
    const { values, positionals } = parseArgs({ args: rest, options: { reason: { type: 'string' } }, allowPositionals: true });
    if (action !== 'end' || !positionals[0] || !values.reason) throw new Error('Use master registry session end SESSION_ID --reason REASON');
    return api.write(`agent-registry/sessions/${encodeURIComponent(positionals[0])}/end`, { reason: values.reason });
  }
  // GY-4086: name or clear the one machine that holds agent logins for linked factories.
  if (collection === 'login-home') {
    if (!action) {
      const current: AgentRegistry = await api.read('agent-registry/document');
      return { loginHome: current.loginHome ?? null };
    }
    if (action === 'clear') {
      const { values } = parseArgs({ args: rest, options: { reason: { type: 'string' } }, allowPositionals: false });
      if (!values.reason) throw new Error('Use master registry login-home clear --reason REASON');
      return api.write('agent-registry/login-home', { host: null, reason: values.reason });
    }
    if (action === 'set') {
      const { values, positionals } = parseArgs({ args: rest, options: { target: { type: 'string' }, reason: { type: 'string' } }, allowPositionals: true });
      const [host] = positionals;
      if (!host || !values.reason) throw new Error('Use master registry login-home set HOST [--target URL] --reason REASON');
      return api.write('agent-registry/login-home', { host, target: values.target ?? null, reason: values.reason });
    }
    throw new Error('Use master registry login-home [set HOST [--target URL] --reason REASON | clear --reason REASON]');
  }
  if (!['runtime', 'model', 'account', 'role'].includes(collection) || !action) throw new Error('Use master registry [propose|history|login-home|runtime|model|account|role|session …]; master guide lists every form');
  const plural = `${collection}s`;
  if (action === 'remove') {
    const { values, positionals } = parseArgs({ args: rest, options: { reason: { type: 'string' } }, allowPositionals: true });
    if (!positionals[0] || !values.reason) throw new Error(`Use master registry ${collection} remove NAME --reason REASON`);
    return api.write(`agent-registry/${plural}/${encodeURIComponent(positionals[0])}/remove`, { reason: values.reason });
  }
  if (collection === 'account' && action === 'quota') {
    const { values, positionals } = parseArgs({ args: rest, options: { reason: { type: 'string' }, 'resets-at': { type: 'string' } }, allowPositionals: true });
    const [name, state] = positionals;
    if (!name || !(quotaStates as readonly string[]).includes(state ?? '') || !values.reason) throw new Error(`Use master registry account quota NAME ${quotaStates.join('|')} [--resets-at ISO] --reason REASON`);
    return api.write(`agent-registry/accounts/${encodeURIComponent(name)}/quota`, { quota: { state, resetsAt: values['resets-at'] ? new Date(values['resets-at']).toISOString() : null }, reason: values.reason });
  }
  // GY-3749: one account's live check, now, outside the 30-minute cache, so a Lead can confirm a repair.
  if (collection === 'account' && action === 'check') {
    const name = rest[0];
    if (!name) throw new Error('Use master registry account check NAME');
    const current: AgentRegistry = await api.read('agent-registry/document');
    const account = current.accounts.find(entry => entry.name === name && entry.credential.host === master.hostId);
    const runtime = current.runtimes.find(entry => entry.name === account?.runtime);
    if (!account || !runtime) throw new Error(`${name} is not a registry account on ${master.hostId}; master registry lists this host's accounts`);
    const diagnostics = await accountCheckDiagnostics(account, runtime, current.models.find(model => model.name === account.model)?.id ?? null);
    for (const line of diagnostics) (options.report ?? console.error)(line);
    const quota = await probeRegistryAccount(current, account, runtime, { smoke: options.smoke });
    await api.write('agent-registry/observe', { host: master.hostId, observations: [{ account: name, quota }] });
    return quota.fault ? `${name}: ${quota.fault} (quota left ${quota.state})`
      : quota.state === 'available' ? `${name} passed its live check`
      : `${name} ${quota.loggedIn === false ? 'is not logged in' : `is ${quota.state}`}: ${quota.reason ?? 'no reason given'}`;
  }
  if (collection === 'model' && action === 'seed') {
    const { values } = parseArgs({ args: rest, options: { reason: { type: 'string' } } });
    if (!values.reason) throw new Error('Use master registry model seed --reason REASON');
    const { models }: AgentRegistry = await api.read('agent-registry/document');
    const seeded: string[] = [];
    for (const price of seedPrices) {
      const existing = models.find(model => model.id === price.id || model.name === price.id);
      if (existing && existing.cost.inputPerMTok !== null && existing.cost.outputPerMTok !== null) continue;
      await api.write('agent-registry/models', { model: { ...existing, name: existing?.name ?? price.id, id: price.id, provider: existing?.provider ?? price.provider, cost: price.cost }, reason: values.reason });
      seeded.push(price.id);
    }
    return { seeded, next: 'Models the sheet does not know keep no price and show as price unknown: name each with master registry model set NAME --id ID --input-cost USD --output-cost USD' };
  }
  if (action !== 'set') throw new Error(`Use master registry ${collection} set … or master registry ${collection} remove NAME --reason REASON`);
  const current: AgentRegistry = await api.read('agent-registry/document');
  if (collection === 'runtime') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { reason: { type: 'string' }, kind: { type: 'string' }, 'headless-arg': { type: 'string', multiple: true }, arg: { type: 'string', multiple: true }, 'home-variable': { type: 'string' }, 'model-flag': { type: 'string' }, 'tools-flag': { type: 'string' }, login: { type: 'string' }, 'login-file': { type: 'string' }, env: { type: 'string', multiple: true }, description: { type: 'string' } } });
    if (!positionals[0] || !values.reason) throw new Error('Use master registry runtime set NAME|@FILE [--kind K] [--arg=A]… --reason REASON; a value that starts with a dash is written onto its flag with =, as --arg=--yes-always and --model-flag=--model');
    if (positionals[0].startsWith('@')) return api.write('agent-registry/runtimes', { runtime: await fromFile(positionals[0]), reason: values.reason });
    const existing = current.runtimes.find(runtime => runtime.name === positionals[0]);
    const environment = values.env ? Object.fromEntries(values.env.map(pair => { const at = pair.indexOf('='); if (at < 1) throw new Error('--env takes NAME=VALUE'); return [pair.slice(0, at), pair.slice(at + 1)]; })) : undefined;
    const launch = { ...(existing?.launch ?? { kind: positionals[0] }), ...defined({ kind: values.kind, args: values.arg, headlessArgs: values['headless-arg'], homeVariable: values['home-variable'], modelFlag: values['model-flag'], toolsFlag: values['tools-flag'], login: values.login, loginFile: values['login-file'], environment }) };
    return api.write('agent-registry/runtimes', { runtime: { ...defined({ description: values.description ?? existing?.description }), name: positionals[0], launch }, reason: values.reason });
  }
  if (collection === 'model') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { reason: { type: 'string' }, provider: { type: 'string' }, id: { type: 'string' }, 'input-cost': { type: 'string' }, 'output-cost': { type: 'string' }, 'cache-read-cost': { type: 'string' }, 'cache-write-cost': { type: 'string' }, 'as-of': { type: 'string' }, tier: { type: 'string' }, context: { type: 'string' }, notes: { type: 'string' } } });
    if (!positionals[0] || !values.reason) throw new Error('Use master registry model set NAME|@FILE [--id ID] [--input-cost USD] [--output-cost USD] [--tier T] --reason REASON');
    if (positionals[0].startsWith('@')) return api.write('agent-registry/models', { model: await fromFile(positionals[0]), reason: values.reason });
    const existing = current.models.find(model => model.name === positionals[0]);
    const price = defined({ inputPerMTok: number(values['input-cost'], '--input-cost'), outputPerMTok: number(values['output-cost'], '--output-cost'), cacheReadPerMTok: number(values['cache-read-cost'], '--cache-read-cost'), cacheWritePerMTok: number(values['cache-write-cost'], '--cache-write-cost') });
    const model = { ...existing, name: positionals[0], ...defined({ provider: values.provider, id: values.id }),
      cost: { ...existing?.cost, ...price, ...(Object.keys(price).length || values['as-of'] ? { asOf: values['as-of'] ?? new Date().toISOString().slice(0, 10) } : {}) },
      capability: { ...existing?.capability, ...defined({ tier: values.tier, contextTokens: number(values.context, '--context'), notes: values.notes }) } };
    return api.write('agent-registry/models', { model, reason: values.reason });
  }
  if (collection === 'account') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { reason: { type: 'string' }, runtime: { type: 'string' }, model: { type: 'string' }, plan: { type: 'string' }, 'monthly-fee': { type: 'string' }, home: { type: 'string' }, host: { type: 'string' }, 'max-sessions': { type: 'string' }, disable: { type: 'boolean' }, enable: { type: 'boolean' }, note: { type: 'string' },
      'key-file': { type: 'string' }, 'key-variable': { type: 'string' }, 'no-key': { type: 'boolean' } } });
    const usage = 'Use master registry account set NAME|@FILE --runtime R --model M [--home PATH] [--host HOST] --reason REASON';
    if (!positionals[0]) throw new Error(usage);
    if (positionals[0].startsWith('@')) {
      const parsed = await fromFile(positionals[0]);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${positionals[0]} must be a JSON object. ${usage}`);
      const raw = parsed as Record<string, unknown>;
      const reason = values.reason ?? (typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : undefined);
      if (!reason) throw new Error(usage);
      const source = (raw.account && typeof raw.account === 'object' && !Array.isArray(raw.account) ? raw.account : raw) as Record<string, unknown>;
      const existing = typeof source.name === 'string' ? current.accounts.find(account => account.name === source.name) : undefined;
      const { quota: _observed, smoke: _smoke, unjudged: _held, quotaDecision: _decided, ...kept } = existing ?? { quota: null };
      const readOnly = new Set(['quota', 'smoke', 'unjudged', 'quotaDecision', 'modelId', 'cost', 'capability', 'roles', 'liveSessions', 'evidence', 'loggedIn', 'usage', 'resetsAt', 'observedAt', 'checkedLive', 'reason', 'fault', 'quotaSource', 'resetUnknown', 'allowance', 'usageNote', 'spend', 'eligible', 'ineligible', 'held', 'host', 'home', 'key', 'credential']);
      const fields = Object.fromEntries(Object.entries(source).filter(([k, v]) => !readOnly.has(k) && !(v === null && (k === 'note' || k === 'plan' || k === 'monthlyFee'))));
      const rawCred = (source.credential && typeof source.credential === 'object' && !Array.isArray(source.credential) ? source.credential : {}) as Record<string, unknown>;
      const key = rawCred.key ?? source.key ?? existing?.credential.key;
      const account = { ...kept, ...fields,
        credential: { host: rawCred.host ?? source.host ?? existing?.credential.host ?? master.hostId, home: rawCred.home !== undefined ? rawCred.home : source.home !== undefined ? source.home : existing?.credential.home ?? null, ...(key ? { key } : {}) } };
      try { return await api.write('agent-registry/accounts', { account, reason }); }
      catch (error) { throw new Error(`${error instanceof Error ? error.message : String(error)} (${usage})`); }
    }
    if (!values.reason) throw new Error(usage);
    const existing = current.accounts.find(account => account.name === positionals[0]);
    if (!existing && (!values.runtime || !values.model)) throw new Error(`${positionals[0]} is a new account; name its --runtime and --model (mainworks master registry lists both)`);
    // `quotaDecision` is the registry's own record of an operator's quota mark (GY-3117), not a
    // field a write names: echoing it back made every typed `account set` on a marked account
    // fail schema validation, so an explicit model change could not even be written (GY-3301).
    const { quota: _observed, smoke: _smoke, unjudged: _held, quotaDecision: _decided, ...kept } = existing ?? { quota: null };
    if (values['no-key'] && (values['key-file'] || values['key-variable'])) throw new Error('--no-key removes the account\'s key; it cannot be combined with --key-file or --key-variable');
    if (!!values['key-file'] !== !!values['key-variable']) throw new Error('Name the key by both --key-file FILE (inside the login home) and --key-variable VAR (the variable the runtime reads it from)');
    const existingKey = existing?.credential.key;
    const key = values['no-key'] ? undefined : values['key-file'] ? { file: values['key-file'], variable: values['key-variable']! } : existingKey;
    const plan = values.plan === 'none' ? undefined : values.plan;
    const account = { ...kept, name: positionals[0], ...(values.plan === 'none' ? { plan: undefined } : {}), ...defined({ runtime: values.runtime, model: values.model, plan, monthlyFee: number(values['monthly-fee'], '--monthly-fee'), note: values.note, maxSessions: number(values['max-sessions'], '--max-sessions'), enabled: values.disable ? false : values.enable ? true : undefined }),
      // The credential stays where the runtime put it: the registry holds only where that is.
      credential: { host: values.host ?? existing?.credential.host ?? master.hostId, home: values.home ?? existing?.credential.home ?? null, ...(key ? { key } : {}) } };
    return api.write('agent-registry/accounts', { account, reason: values.reason });
  }
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { reason: { type: 'string' }, concurrency: { type: 'string' },
    arg: { type: 'string', multiple: true }, tool: { type: 'string', multiple: true }, model: { type: 'string' }, 'clear-policy': { type: 'boolean' }, 'separate-codex-review': { type: 'boolean' } } });
  const [name, list] = positionals;
  if (!(fleetRoles as readonly string[]).includes(name ?? '') || !values.reason) throw new Error(`Use master registry role set ${fleetRoles.join('|')} ACCOUNT[,ACCOUNT…] [--concurrency N] [--arg=A]… [--tool T]… [--model M] [--clear-policy] --reason REASON`);
  const existing = current.roles.find(role => role.name === name);
  const accounts = list === undefined ? existing?.accounts : list.split(',').map(entry => entry.trim()).filter(Boolean);
  const concurrency = number(values.concurrency, '--concurrency') ?? existing?.concurrency;
  if (!accounts || concurrency === undefined) throw new Error(`${name} is a new role; name its accounts in preference order and its --concurrency`);
  // The policy is changed only where a flag names it; --clear-policy starts it from empty. `--model none` drops the override.
  const base = values['clear-policy'] ? emptyRolePolicy() : rolePolicy(existing);
  if (values['separate-codex-review'] && name !== 'reviewer') throw new Error('--separate-codex-review applies only to the reviewer role');
  const policy = { ...base, ...defined({ args: values.arg, tools: values.tool?.flatMap(entry => entry.split(',').map(tool => tool.trim()).filter(Boolean)), model: values.model === undefined ? undefined : values.model === 'none' ? null : values.model }) };
  if (values['separate-codex-review']) policy.separateCodexReview = true;
  if (name === 'worker') await smokeNewPiWorkers(master.hostId, current, accounts.filter(account => !existing?.accounts.includes(account)), options.smoke ?? (account => smokePiWorker(master, account)));
  const empty = !policy.args.length && !policy.tools.length && policy.model === null && !policy.separateCodexReview;
  return api.write('agent-registry/roles', { role: { name, accounts, concurrency, ...(empty && !existing?.policy ? {} : { policy }) }, reason: values.reason });
}

/**
 * GY-3721: a Pi account on this host joins the worker role only once one prompt, on the launch its
 * worker gets (GY-3738: smokePiWorker, the same launch and sandbox as dispatch), answers.
 */
async function smokeNewPiWorkers(host: string, registry: AgentRegistry, added: string[], smoke: (account: FleetLaunchAccount) => Promise<SmokeResult>) {
  for (const name of added) {
    const account = registry.accounts.find(entry => entry.name === name), runtime = registry.runtimes.find(entry => entry.name === account?.runtime);
    if (!account || runtime?.launch.kind !== 'pi' || account.credential.host !== host) continue;
    const modelId = registry.models.find(model => model.name === account.model)?.id ?? null;
    const result = await smoke({ name, kind: 'pi', home: account.credential.home, key: account.credential.key ?? null,
      fleet: { runtime: runtime.name, contract: runtime.launch, model: account.model, modelId, session: 'smoke', reason: 'worker role smoke', role: 'worker' } });
    if (!result.ok) throw new Error(`${name} cannot build: its worker launch did not authenticate: ${(result.error ?? 'no answer').replace(/\s+/g, ' ').trim()}. Log it in, then set the role again.`);
  }
}

/**
 * `mainworks master workers [N]` (GY-3285): the one knob for how many workers the install runs. N is
 * the worker role's concurrency — sessions per account — so the install runs its accounts times N;
 * the loop adds the worker identities and profiles itself. Without N it reports the limit.
 */
export async function workersCommand(args: string[], api: RegistryCommandApi) {
  const current: AgentRegistry = await api.read('agent-registry/document');
  const role = current.roles.find(entry => entry.name === 'worker');
  if (!role) throw new Error('The registry names no worker role; name its accounts with master registry role set worker ACCOUNT[,ACCOUNT…] --concurrency N --reason REASON');
  const concurrency = args[0] === undefined ? role.concurrency : Number(args[0]);
  if (!Number.isInteger(concurrency) || concurrency < 0) throw new Error('Use master workers N, the worker sessions each account of the worker role runs at once');
  if (concurrency !== role.concurrency) await api.write('agent-registry/roles', { role: { name: 'worker', accounts: role.accounts, concurrency, ...(role.policy ? { policy: role.policy } : {}) }, reason: `master workers ${concurrency}` });
  // GY-3730: only accounts a worker launch can start are capacity; the rest are named on the same line.
  const { launchable, unlaunchable } = workerAccounts(current), allowed = roleLimit({ ...role, accounts: launchable, concurrency });
  return { allowed, accounts: launchable, unlaunchable, perAccount: concurrency,
    line: [`${allowed} workers allowed: ${launchable.length} account${launchable.length === 1 ? '' : 's'} × ${concurrency} each; master status shows workers running/allowed.`, unlaunchable.length ? `${unlaunchableLine(unlaunchable)} ${unlaunchableNext}.` : null].filter(Boolean).join(' ') };
}

/**
 * What `master init` adds to its report: the logins this host already has and the registry they
 * imply, so a new installation reaches a working fleet without a hand-written profile. Nothing is
 * stored until the operator accepts it, and a failed discovery never fails the install.
 */
export async function initialFleetProposal(master: Pick<MasterConfig, 'url' | 'hostId'>, token: string, fetcher: typeof fetch = fetch) {
  try {
    const response = await fetcher(`${master.url}/api/agent-registry/document`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return { proposal: null, next: `The control plane at ${master.url} does not serve an agent registry (status ${response.status}); deploy a release that does, then run mainworks master registry propose` };
    const logins = await discoverHostLogins(), proposal = proposeFleet(logins, master.hostId, await response.json(), installDirectory);
    return { discovered: logins.map(login => ({ account: login.name, runtime: login.runtime, home: login.home, loggedIn: login.loggedIn, login: login.login })), proposal,
      next: proposal.accounts.length ? 'mainworks master registry propose --apply stores this fleet in the control plane' : logins.length ? 'Every login found on this host is already registered (or logged out); mainworks master registry shows the fleet' : 'No agent CLI login was found on this host; log one in, then run mainworks master registry propose --apply' };
  } catch (error) { return { proposal: null, next: `The fleet proposal could not be prepared (${error instanceof Error ? error.message : 'unknown reason'}); run mainworks master registry propose once the control plane answers` }; }
}
