import type { FleetClient, FleetSelection } from '../../src/fleet.js';
import { applyRegistryMutation } from '../../src/model-boundary/registry.js';
import { chooseSession, emptyRegistry, endRegistrySession, foldObservations, proposedRuntimes, supersededByRequest, type AgentRegistry, type FleetRoleName, type FleetSession, type RegistryMutation } from '../../src/model/registry.js';

export interface MemoryRegistryOptions {
  now?: () => number;
  actor?: string;
  supersede?: boolean;
  fold?: boolean;
  sessionId?: (account: string, seq: number) => string;
  onEvent?: (kind: string, change: unknown, registry: AgentRegistry) => void;
}

/**
 * In-memory FleetClient matching the control-plane registry contract: folds observations on
 * observe and select, chooses sessions with chooseSession, tracks live sessions, and ends them
 * via endRegistrySession.
 */
export function memoryRegistry(initial?: AgentRegistry, options: MemoryRegistryOptions = {}) {
  let registry: AgentRegistry = initial ?? emptyRegistry();
  const now = options.now ?? (() => Date.now());
  const actor = options.actor ?? 'coordinator';
  const fold = options.fold ?? true;
  const iso = () => new Date(now()).toISOString();
  let seq = 0;

  const mutate = (kind: RegistryMutation, input: unknown, by = 'operator') => {
    registry = applyRegistryMutation(registry, kind, input, { actor: by, at: iso() }).registry;
    options.onEvent?.(kind, input, registry);
    return registry.revision;
  };

  const client: FleetClient = {
    document: async () => structuredClone(registry),
    observe: async request => {
      if (!fold) return { changed: false, revision: registry.revision };
      const at = iso();
      const changed = foldObservations(registry, request, { actor, at });
      if (changed) { registry.revision++; registry.updatedAt = at; }
      return { changed, revision: registry.revision };
    },
    select: async request => {
      const at = iso();
      if (options.supersede) {
        for (const superseded of supersededByRequest(registry, request)) Object.assign(superseded, { endedAt: at, endReason: 'superseded' });
      }
      if (fold) foldObservations(registry, request, { actor, at });
      const choice = chooseSession(registry, request, now());
      if (!choice.account) {
        options.onEvent?.('refused', { reason: choice.reason }, registry);
        return { selected: false, reason: choice.reason, skipped: choice.skipped, session: null, account: null, runtime: null, model: null, revision: registry.revision } satisfies FleetSelection;
      }
      const id = options.sessionId ? options.sessionId(choice.account.name, ++seq) : `session-${++seq}`;
      const session: FleetSession = {
        id, role: request.role, account: choice.account.name, runtime: choice.runtime.name, model: choice.model.name,
        host: request.host, work: request.work, principal: request.principal, group: request.group,
        selectedAt: at, selectedBy: actor, reason: choice.reason, skipped: choice.skipped, endedAt: null, endReason: null,
      };
      registry.sessions.push(session);
      registry.revision++;
      registry.updatedAt = at;
      options.onEvent?.('selected', { session }, registry);
      return { selected: true, reason: choice.reason, skipped: choice.skipped, session, account: choice.account, runtime: choice.runtime, model: choice.model, policy: choice.policy, revision: registry.revision };
    },
    end: async (id, reason, outcome) => {
      const at = iso();
      const session = registry.sessions.find(entry => entry.id === id);
      if (session && endRegistrySession(registry, session, reason.slice(0, 500), outcome, at)) {
        registry.revision++;
        registry.updatedAt = at;
        options.onEvent?.('session-ended', { session: id, reason, outcome }, registry);
      }
    },
  };

  return { client, mutate, current: () => registry, live: () => registry.sessions.filter(session => !session.endedAt) };
}

/**
 * An in-memory control-plane registry for tests that launch a session: the registry is the only
 * authority for slots and accounts, so every launch needs one. One account per runtime named, on
 * `host` (login `home`, default none), in every role named.
 */
export function registryFixture(host: string, runtimes: string[], roles: FleetRoleName[] = ['worker'], concurrency = 4, home: string | null = null) {
  const mem = memoryRegistry(undefined, { fold: false });
  mem.mutate('apply', {
    runtimes: proposedRuntimes.filter(runtime => runtimes.includes(runtime.name)), models: [{ name: 'default', id: null }],
    accounts: runtimes.map(runtime => ({ name: `${runtime}-fixture`, runtime, model: 'default', credential: { host, home } })),
    roles: roles.map(name => ({ name, accounts: runtimes.map(runtime => `${runtime}-fixture`), concurrency })), reason: 'fixture',
  });
  return { client: mem.client, probe: { registry: mem.client, quota: false, cacheMs: 0 } as const, sessions: () => mem.current().sessions };
}
