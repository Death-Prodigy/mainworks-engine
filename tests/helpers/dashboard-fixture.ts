import type { Work } from '../../src/model.js';
import { boardFromStatus } from '../../src/model/board.js';
import { NOW, boardApi, boardStatus, boardWork, live } from '../../browser-tests/ui-board.js';
// @ts-expect-error Dependency-free fixture and screenshot script.
import { fixtureApi, fixtureStatus, fixtureWork } from '../../scripts/dashboard-fixture.mjs';
import { unknownFeatures } from '../../web/features.js';
import type { Dashboard } from '../../web/pages/dashboard.js';

export { NOW };
const noop = () => {};

/** The GY-161 board fixture (browser-tests/ui-board.ts). */
export const board = (): Work[] => boardWork() as unknown as Work[];
/** The audit fixture (scripts/dashboard-fixture.mjs) with merged items marked live. */
export const auditBoard = (): Work[] => (fixtureWork() as unknown as Work[]).map(live);
/** Look up one item by key on WORK (defaults to the GY-161 board). */
export const find = (key: string, work: Work[] = board()): Work => work.find(item => item.key === key)!;

function make(overrides: Partial<Dashboard>, defaults: Pick<Dashboard, 'work' | 'status' | 'events' | 'api'>): Dashboard {
  const d: Dashboard = {
    token: 'fixture', ...defaults, error: '', connected: true, lastUpdated: '12:00:00', view: 'work', setView: noop,
    filter: null, setFilter: noop, selected: null, setSelected: noop, creating: false, setCreating: noop, busy: false, setBusy: noop,
    observedAt: NOW, jobs: [], query: '', setQuery: noop, operatorAgents: [], operatorAgentsError: null, features: unknownFeatures,
    editingRequirements: false, setEditingRequirements: noop, sessionEpoch: { current: 0 },
    refresh: async () => {}, action: async () => {}, setError: noop, signOut: noop, ...overrides,
  };
  return 'board' in overrides ? d : { ...d, board: boardFromStatus(d.work, d.observedAt, d.status) };
}

/** Dashboard props over the GY-161 board fixture; computes `board` via `boardFromStatus` unless overridden. */
export const dashboard = (overrides: Partial<Dashboard> = {}, role = 'admin'): Dashboard =>
  make(overrides, { work: overrides.work ?? board(), status: overrides.status ?? boardStatus(role), events: [], api: async path => boardApi(path, role) });

/** Dashboard props over the audit fixture (scripts/dashboard-fixture.mjs); computes `board` unless overridden. */
export const auditDashboard = (overrides: Partial<Dashboard> = {}, role = 'admin'): Dashboard =>
  make(overrides, { work: overrides.work ?? auditBoard(), status: overrides.status ?? fixtureStatus(role), events: overrides.events ?? (fixtureApi('events') as any[]), api: async path => fixtureApi(path, role) });
