import { test, expect, type Page } from '@playwright/test';
import { LINES, friendlyName } from '../web/fun';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openSignedIn } from './signed-in';

// This spec proves motion, so it asks for it over the suite's reduced-motion default.
test.use({ reducedMotion: 'no-preference' });

// GY-3268: the dashboard is fun — named agents, a line about building, playful empty states and a
// small celebration when work ships — in the one mode the dashboard has (GY-3320); reduced motion stops the confetti.
const builder = 'graphyard-claude-1', master = 'cryptob1-graphyard-master';
const name = friendlyName(builder)!;
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const session = (id: string, kind: string, principal: string) => ({ id, kind, principal, epoch: 1, runtime: 'claude', host: 'host', workspace: null, tab: null, pane: null, agentName: principal, role: kind,
  head: null, attach: null, transcript: null, subject: 'GY-1: Change priority from the dashboard', startedAt: at(5), updatedAt: at(0), endedAt: null, state: 'running', outcome: null, observed: 'working', observedAt: at(0) });
const item = (key: string, title: string) => ({ dependencies: [], scenarioRequirements: [], id: `fixture-${key}`, key, title, description: title, type: 'feature', priority: 2, stage: 'build', stageEnteredAt: at(5), ready: true,
  policy: { review: true, checks: ['test'] }, policyRevision: 1, revision: 1, violations: [], workspaces: [], criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:dashboard-fun'] }], evidence: [],
  gates: [{ name: 'build', passed: false, reasons: ['Worker has not submitted implementation for this attempt'] }], lease: { epoch: 1, owner: builder, expiresAt: at(-60) }, implementers: [builder],
  sessions: [session(`${builder}:1`, 'implementation', builder), session('master:1', 'coordination', master)] });
// GY-3601: its Builder claimed it 38 minutes before it merged, so the toast says how long it took.
const merged = (work: any) => ({ ...work, stage: 'done', lease: undefined, gates: [], lastAssignment: { owner: builder, epoch: 1, claimedAt: at(38) }, delivery: { mergedAt: new Date().toISOString(), mergeSha: 'a'.repeat(40) } });

async function serve(page: Page, work: any[]) {
  const state = { work };
  await openSignedIn(page, {
    work: () => state.work, now: () => new Date().toISOString(),
    status: { actor: { id: 'operator', role: 'admin', sessionKind: 'human' } },
    routes: { events: [{ seq: 2, kind: 'claim', actor: builder, created_at: at(4) }, { seq: 1, kind: 'ready', actor: master, created_at: at(5) }] },
  });
  // GY-3719: sign-in may take as long as the page itself allows it; a loaded gate host spent past the 5 s default.
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
  return state;
}
const live = { timeout: 15_000 };

test('e2e:dashboard-fun — named agents on every page, a rotating line, and a toast with confetti when an item merges', async ({ page }) => {
  test.setTimeout(90_000);
  const state = await serve(page, [item('GY-1', 'Change priority from the dashboard'), item('GY-2', 'Another change')]);
  // The Work page: the builder by its friendly name, the account id on hover.
  const agent = page.locator(`[data-row="GY-1"] [data-agent="${builder}"]`);
  await expect(agent).toHaveText(name);
  await expect(agent).toHaveAttribute('title', builder);
  // One of the lines, and a tap shows another.
  const line = page.locator('[data-build-line]');
  const first = await line.textContent();
  expect(LINES).toContain(first);
  await line.click();
  await expect(line).not.toHaveText(first!);
  expect(LINES).toContain(await line.textContent());

  // The item history names the same account the same way, and the master as the Master.
  await page.getByRole('link', { name: /Change priority from the dashboard.*GY-1/ }).click();
  await page.getByRole('tab', { name: 'Details' }).click();
  await page.locator('.full-history > summary').click();
  const history = page.getByRole('region', { name: 'History entries' });
  await expect(history.locator(`[data-agent="${builder}"]`)).toHaveText(name);
  await expect(history.locator(`[data-agent="${master}"]`)).toHaveText('the Master');
  await expect(history.locator(`[data-agent="${builder}"]`)).toHaveAttribute('title', builder);

  // The Workers page: the same name for the same account, the master as the Master.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('navigation', { name: 'Pages in this section' }).getByRole('button', { name: 'Workers', exact: true }).click();
  const sessions = page.getByRole('table', { name: 'Agent sessions' });
  await expect(sessions.locator(`[data-agent="${builder}"]`).first()).toHaveText(name);
  await expect(sessions.locator(`[data-agent="${master}"]`).first()).toHaveText('the Master');

  // GY-1 merges while the page is open: a toast names the change, its Builder and how long it took, and confetti runs.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Work', exact: true }).click();
  state.work = [merged(state.work[0]), state.work[1]];
  await expect(page.locator('[data-toast="GY-1"]')).toContainText(`${name} shipped “Change priority from the dashboard” in 38 min`, live);
  await expect(page.locator('.confetti')).toHaveCount(1);
  await expect(page.locator('.confetti.big')).toHaveCount(0);

});

test('e2e:dashboard-fun — with reduced motion set, a merge brings the toast and no confetti', async ({ page }) => {
  test.setTimeout(60_000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const state = await serve(page, [item('GY-1', 'Change priority from the dashboard')]);
  state.work = [merged(state.work[0])];
  await expect(page.locator('[data-toast="GY-1"]')).toContainText(`${name} shipped “Change priority from the dashboard” in 38 min`, live);
  await expect(page.locator('.confetti')).toHaveCount(0);
});

test('e2e:dashboard-fun — a goal whose last task ships gets a larger burst', async ({ page }) => {
  test.setTimeout(60_000);
  const earlier = merged({ ...item('GY-1', 'Earlier task'), goal: 'Six merges an hour' });
  const last = { ...item('GY-2', 'Change priority from the dashboard'), goal: 'Six merges an hour' };
  const state = await serve(page, [earlier, last]);
  state.work = [earlier, merged(last)];
  await expect(page.locator('[data-toast="GY-2"]')).toContainText(`${name} shipped “Change priority from the dashboard” in 38 min`, live);
  await expect(page.locator('[data-toast="GY-2"]')).toContainText('That finishes “Six merges an hour”.');
  await expect(page.locator('.confetti.big')).toHaveCount(1);
});

test('e2e:dashboard-fun — an empty board shows the playful empty-state line', async ({ page }) => {
  // GY-3719: a loaded batch-gate host spends over 30 s on sign-in alone, so this test gets its siblings' budget.
  test.setTimeout(60_000);
  await serve(page, []);
  await expect(page.getByRole('heading', { name: 'The yard is quiet. File a goal and wake the crew.' })).toBeVisible();
});
