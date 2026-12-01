import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runCycle } from '../src/daemon/cycle.js';
import { boundedPersist } from '../src/daemon/liveness.js';
import { boundDaemonState, daemonStateSchema, emptyDaemonState, readDaemonState, writeDaemonState, type DaemonState } from '../src/daemon/state.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { masterConfigSchema } from '../src/master/profiles.js';

const start = Date.parse('2030-09-01T00:00:00Z');
const iso = new Date(start).toISOString();
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');

async function loopConfig(name: string) {
  const directory = await temporaryDirectory(name);
  return masterConfigSchema.parse({
    version: 1, url: 'https://graphyard.example', credentialFile: join(directory, 'coordinator.token'), cliPath: '/bin/graphyard',
    repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', workers: [],
  });
}

test('unit:loop-state-clamps-every-bounded-string — a 5,000-character host reason and a 300-character merge-writer step are clamped and the cycle persists', async () => {
  const config = await loopConfig('loop-state-clamps-cycle');
  const reason = `ssh refused ${'r'.repeat(4988)}`, step = `running remote shard ${'s'.repeat(279)}`;
  assert.equal(reason.length, 5000);
  assert.equal(step.length, 300);
  const state = emptyDaemonState(config);
  state.hosts = [{ host: 'vish-msi', away: true, reason, cores: null, celsius: null, steal: null, runs: null }];
  state.mergeWriter.inFlight = { key: 'GY-2', id: 'w2', head: sha('h2'), startedAt: iso, attempt: 'att-1', step, stepStartedAt: iso };
  const effects: DaemonEffects = boundedPersist({
    snapshot: async () => ({ work: [], now: iso }),
    agents: () => [],
    credentials: async () => ({}),
    closeSession: () => {},
    dispatch: async () => ({ pane: 'p1', epoch: 1 }),
    persist: next => writeDaemonState(config, next),
  });

  await runCycle(config, state, effects, () => start);

  const saved = await readDaemonState(process.cwd(), config);
  assert.equal(saved.hosts[0]?.reason, `${reason.slice(0, 999)}…`);
  assert.equal(saved.mergeWriter.inFlight?.step, `${step.slice(0, 99)}…`);
});

/** A value the schema accepts in every way but length: every field present, every bounded string and record key over its bound. */
function overLong(schema: any): unknown {
  const zod = schema._zod, def = zod.def;
  switch (def.type) {
    case 'string': {
      const bag = zod.bag ?? {};
      if (bag.patterns?.size) return 'a'.repeat(40);
      if (bag.format) return iso;
      return bag.maximum !== undefined ? 'x'.repeat(bag.maximum + 37) : 'xyz';
    }
    case 'optional': case 'nullable': case 'default': case 'prefault': case 'readonly': case 'catch': return overLong(def.innerType);
    case 'pipe': return overLong(def.in._zod.def.type === 'transform' ? def.out : def.in);
    case 'literal': return def.values[0];
    case 'enum': return Object.values(def.entries)[0];
    case 'number': return Math.min(Math.max(zod.bag?.minimum ?? 1, 1), zod.bag?.maximum ?? Infinity);
    case 'boolean': return false;
    case 'unknown': return null;
    case 'array': return Array.from({ length: Math.max(zod.bag?.minimum ?? 1, 1) }, () => overLong(def.element));
    case 'tuple': return def.items.map(overLong);
    case 'record': return { [overLong(def.keyType) as string]: overLong(def.valueType) };
    case 'object': return Object.fromEntries(Object.entries(def.shape).map(([key, field]) => [key, overLong(field)]));
    default: throw new Error(`no over-long value for a ${def.type} schema`);
  }
}

/** Every bounded string in `value`, with its bound, found by walking the schema. */
function boundedStrings(schema: any, value: unknown, path: string, out: Array<{ path: string; value: string; max: number }>) {
  const zod = schema._zod, def = zod.def;
  if (value === null || value === undefined) return out;
  if (def.type === 'string' && zod.bag?.maximum !== undefined && !zod.bag.patterns?.size) out.push({ path, value: value as string, max: zod.bag.maximum });
  else if (def.innerType) boundedStrings(def.innerType, value, path, out);
  else if (def.type === 'pipe') boundedStrings(def.in._zod.def.type === 'transform' ? def.out : def.in, value, path, out);
  else if (def.type === 'array') (value as unknown[]).forEach((entry, index) => boundedStrings(def.element, entry, `${path}[${index}]`, out));
  else if (def.type === 'tuple') def.items.forEach((item: unknown, index: number) => boundedStrings(item, (value as unknown[])[index], `${path}[${index}]`, out));
  else if (def.type === 'object') for (const [key, field] of Object.entries(def.shape)) boundedStrings(field, (value as any)[key], `${path}.${key}`, out);
  else if (def.type === 'record') for (const [key, entry] of Object.entries(value as object)) {
    boundedStrings(def.keyType, key, `${path}{key}`, out);
    boundedStrings(def.valueType, entry, `${path}.${key.slice(0, 20)}`, out);
  }
  return out;
}

test('unit:loop-state-clamps-every-bounded-string — a state with every bounded string over its limit is clamped with an ellipsis and saves', async () => {
  const config = await loopConfig('loop-state-clamps-every-field');
  const state = { ...(overLong(daemonStateSchema) as DaemonState), url: config.url, repository: config.repository };
  const before = boundedStrings(daemonStateSchema, state, 'state', []);
  assert.ok(before.length > 150, `expected the whole cursor to carry bounded strings, found ${before.length}`);
  assert.ok(before.every(entry => entry.value.length > entry.max));
  assert.ok(before.some(entry => entry.path.startsWith('state.hosts[0].reason')));

  boundDaemonState(state);
  const after = boundedStrings(daemonStateSchema, state, 'state', []);
  assert.equal(after.length, before.length);
  for (const entry of after) assert.equal(entry.value, `${'x'.repeat(entry.max - 1)}…`, entry.path);
  assert.doesNotThrow(() => daemonStateSchema.parse(state));

  await writeDaemonState(config, state);
  const saved = await readDaemonState(process.cwd(), config);
  assert.equal(saved.hosts[0]?.reason, `${'x'.repeat(999)}…`);
});
