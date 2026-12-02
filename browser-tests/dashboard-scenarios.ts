import { expect as baseExpect, type Page } from '@playwright/test';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login.js';
import { installApiFixture, signIn } from './signed-in.js';

export interface DashboardScenarioOptions {
  fixture?: (page: Page) => Promise<unknown>;
  login?: (page: Page) => Promise<void>;
  sidebarEntry?: (page: Page, entry: string) => Promise<void>;
  openPage?: (page: Page, section: 'Work' | 'Tests' | 'Settings', tab: string) => Promise<void>;
  delayMs?: number;
  onDelay?: (message: string) => void;
  expect?: typeof baseExpect;
}

const isScenarioApi = (url: string) => new URL(url).pathname === '/api/scenarios';
const savedScenario = {
  id: 'saved-case',
  title: 'Saved case',
  purpose: 'Proves the library survives a failed re-read',
  setup: ['a condition'],
  steps: ['an action'],
  expected: ['an assertion'],
  environment: 'staging',
  runner: 'Playwright',
  testPath: 'tests/e2e/saved.spec.ts',
  revision: 1,
  hash: 'abc123',
  createdAt: '2026-01-01T00:00:00Z',
  createdBy: 'fixture',
};

async function defaultFixture(page: Page) {
  await installApiFixture(page, { work: [] });
  await page.goto('/?sign-in#work');
}

async function defaultLogin(page: Page) {
  await signIn(page, null);
  await baseExpect(page.locator('header.main-top-bar')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
}

async function defaultSidebarEntry(page: Page, entry: string) {
  const mainNav = page.getByRole('navigation', { name: 'Main' });
  const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
  if (['Home', 'Work', 'Lead', 'Settings'].includes(entry)) {
    await mainNav.getByRole('link', { name: new RegExp(`^${entry}(\\s+\\d+)?$`) }).click();
  } else if (entry === 'Tests') {
    await mainNav.getByRole('link', { name: 'Work', exact: true }).click();
    await tabs.getByRole('button', { name: 'Tests', exact: true }).click();
  }
}

async function defaultOpenPage(page: Page, section: 'Work' | 'Tests' | 'Settings', tab: string, expect = baseExpect) {
  await defaultSidebarEntry(page, section === 'Settings' ? 'Settings' : 'Work');
  const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
  await expect(tabs).toBeVisible();
  const advanced = tabs.locator('details.tabs-advanced');
  const btn = tabs.getByRole('button', { name: tab, exact: true });
  if (!(await btn.isVisible()) && (await advanced.count())) await advanced.locator('summary').click();
  await btn.click();
}

async function delayScenarioRoute(tag: string, options: DashboardScenarioOptions) {
  const delayMs = options.delayMs ?? 0;
  if (!delayMs) return;
  options.onDelay?.(`${tag}: delayed ${delayMs} ms`);
  await new Promise(resolve => setTimeout(resolve, delayMs));
}

/** Opens Test cases and waits for ScenarioLibrary's own initial GET /api/scenarios response to settle. */
async function openTestCases(page: Page, options: DashboardScenarioOptions) {
  const expect = options.expect ?? baseExpect;
  const sidebarEntry = options.sidebarEntry ?? defaultSidebarEntry;
  await sidebarEntry(page, 'Work');
  const tabs = page.getByRole('navigation', { name: 'Pages in this section' });
  await expect(tabs).toBeVisible();
  const advanced = tabs.locator('details.tabs-advanced');
  const btn = tabs.getByRole('button', { name: 'Test cases', exact: true });
  if (!(await btn.isVisible()) && (await advanced.count())) await advanced.locator('summary').click();
  const read = page.waitForRequest(req => isScenarioApi(req.url()) && req.method() === 'GET');
  await btn.click();
  await (await read).response();
}

async function publishCase(page: Page, id: string) {
  await page.getByRole('button', { name: '＋ New test case' }).click();
  await page.getByLabel('Stable ID').fill(id);
  await page.getByLabel('Title', { exact: true }).fill('Published case');
  await page.getByLabel('Purpose').fill('Publishes while the catalog read fails');
  await page.getByLabel('Steps — one action per line').fill('an action');
  await page.getByLabel('Expected results — one assertion per line').fill('an assertion');
  await page.getByLabel('Test file in Git').fill('tests/e2e/published.spec.ts');
  const published = page.waitForResponse(response => isScenarioApi(response.url()) && response.request().method() === 'POST');
  const reread = page.waitForResponse(response => isScenarioApi(response.url()) && response.request().method() === 'GET');
  reread.catch(() => {});
  await page.getByRole('button', { name: 'Publish test case' }).click();
  if ((await published).ok()) await reread;
}

export const dashboardScenarioCases: { name: string; run: (page: Page, options?: DashboardScenarioOptions) => Promise<void> }[] = [
  {
    name: 'scenario loading, failure, retry and real empty library are distinct',
    async run(page, options = {}) {
      const expect = options.expect ?? baseExpect;
      const fixture = options.fixture ?? defaultFixture;
      const login = options.login ?? defaultLogin;
      const openPage = options.openPage ?? ((p, s, t) => defaultOpenPage(p, s, t, expect));
      await fixture(page); let release: () => void = () => {}; let failing = true;
      const pending = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/api/scenarios', async route => {
        await pending;
        await delayScenarioRoute('dashboard-scenario-retry', options);
        return route.fulfill(failing ? { status: 503, json: { error: 'Runner catalog unavailable' } } : { json: [] });
      });
      await login(page);
      const initialRead = page.waitForRequest(req => isScenarioApi(req.url()) && req.method() === 'GET');
      await openPage(page, 'Tests', 'Test cases');
      const initialRequest = await initialRead;
      await expect(page.getByRole('status')).toHaveText('Loading test cases…');
      await expect(page.getByText('No test cases yet.')).toHaveCount(0);
      release(); await initialRequest.response();
      await expect(page.getByRole('alert')).toContainText('unavailable');
      await expect(page.getByText('No test cases yet.')).toHaveCount(0);
      failing = false;
      const retryRead = page.waitForResponse(response => isScenarioApi(response.url()) && response.request().method() === 'GET' && response.status() === 200);
      await page.getByRole('button', { name: 'Retry loading test cases' }).click();
      await retryRead;
      await expect(page.getByText('No test cases yet.')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
    },
  },
  {
    name: 'a failed re-read keeps already-observed test cases visible and marks them stale',
    async run(page, options = {}) {
      const expect = options.expect ?? baseExpect;
      const fixture = options.fixture ?? defaultFixture;
      const login = options.login ?? defaultLogin;
      await fixture(page); let reads = false;
      await page.route('**/api/scenarios', async route => {
        await delayScenarioRoute('dashboard-scenario-publish', options);
        return route.request().method() === 'POST' ? (reads = true, route.fulfill({ json: savedScenario }))
          : reads ? route.fulfill({ status: 503, json: { error: 'Runner catalog unavailable' } }) : route.fulfill({ json: [savedScenario] });
      });
      await login(page); await openTestCases(page, options);
      await expect(page.getByRole('heading', { name: 'Saved case' })).toBeVisible();
      await publishCase(page, 'published-case');
      await expect(page.getByRole('alert')).toContainText('unavailable');
      await expect(page.getByRole('heading', { name: 'Saved case' })).toBeVisible();
      await expect(page.getByText('Previously loaded definitions are shown; they may be stale.')).toBeVisible();
      await expect(page.getByText('No test cases yet.')).toHaveCount(0);
    },
  },
  {
    name: 'a failed re-read reports unknown contents instead of claiming an empty or shown library',
    async run(page, options = {}) {
      const expect = options.expect ?? baseExpect;
      const fixture = options.fixture ?? defaultFixture;
      const login = options.login ?? defaultLogin;
      await fixture(page); let reads = false;
      await page.route('**/api/scenarios', async route => {
        await delayScenarioRoute('dashboard-scenario-publish', options);
        return route.request().method() === 'POST' ? (reads = true, route.fulfill({ json: savedScenario }))
          : reads ? route.fulfill({ status: 503, json: { error: 'Runner catalog unavailable' } }) : route.fulfill({ json: [] });
      });
      await login(page); await openTestCases(page, options);
      await expect(page.getByText('No test cases yet.')).toBeVisible();
      await publishCase(page, 'published-case');
      await expect(page.getByRole('alert')).toContainText('unavailable');
      await expect(page.getByText('No test cases yet.')).toHaveCount(0);
      await expect(page.getByText('Previously loaded definitions are shown; they may be stale.')).toHaveCount(0);
      await expect(page.getByText('The library could not be re-read; its current contents are unknown.')).toBeVisible();
      await expect(page.getByText('Test cases could not be re-read. Retry to observe the library.')).toBeVisible();
    },
  },
  {
    name: 'a rejected publish never reports the library as unread or stale',
    async run(page, options = {}) {
      const expect = options.expect ?? baseExpect;
      const fixture = options.fixture ?? defaultFixture;
      const login = options.login ?? defaultLogin;
      await fixture(page);
      await page.route('**/api/scenarios', async route => {
        await delayScenarioRoute('dashboard-scenario-publish', options);
        return route.request().method() === 'POST'
          ? route.fulfill({ status: 400, json: { error: 'Stable ID exceeds 100 characters' } }) : route.fulfill({ json: [savedScenario] });
      });
      await login(page); await openTestCases(page, options);
      await expect(page.getByRole('heading', { name: 'Saved case' })).toBeVisible();
      await publishCase(page, 'rejected-case');
      await expect(page.getByRole('alert')).toContainText('Stable ID exceeds 100 characters');
      await page.getByRole('button', { name: 'Close form' }).click();
      await expect(page.getByRole('heading', { name: 'Saved case' })).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByText('Previously loaded definitions are shown; they may be stale.')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Retry loading test cases' })).toHaveCount(0);
    },
  },
  {
    name: 'a rejected publish leaves a confirmed empty library reported as empty',
    async run(page, options = {}) {
      const expect = options.expect ?? baseExpect;
      const fixture = options.fixture ?? defaultFixture;
      const login = options.login ?? defaultLogin;
      await fixture(page);
      await page.route('**/api/scenarios', async route => {
        await delayScenarioRoute('dashboard-scenario-publish', options);
        return route.request().method() === 'POST'
          ? route.fulfill({ status: 400, json: { error: 'Stable ID exceeds 100 characters' } }) : route.fulfill({ json: [] });
      });
      await login(page); await openTestCases(page, options);
      await expect(page.getByText('No test cases yet.')).toBeVisible();
      await publishCase(page, 'rejected-case');
      await expect(page.getByRole('alert')).toContainText('Stable ID exceeds 100 characters');
      await page.getByRole('button', { name: 'Close form' }).click();
      await expect(page.getByText('No test cases yet.')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByText('The library could not be re-read; its current contents are unknown.')).toHaveCount(0);
      await expect(page.getByText('Test cases could not be re-read. Retry to observe the library.')).toHaveCount(0);
    },
  },
  {
    name: 'a publish error is not carried into the next form',
    async run(page, options = {}) {
      const expect = options.expect ?? baseExpect;
      const fixture = options.fixture ?? defaultFixture;
      const login = options.login ?? defaultLogin;
      await fixture(page); let reject = true;
      await page.route('**/api/scenarios', async route => {
        await delayScenarioRoute('dashboard-scenario-publish', options);
        return route.request().method() === 'POST'
          ? (reject ? route.fulfill({ status: 400, json: { error: 'Stable ID exceeds 100 characters' } }) : route.fulfill({ json: savedScenario }))
          : route.fulfill({ json: [] });
      });
      await login(page); await openTestCases(page, options);
      await expect(page.getByText('No test cases yet.')).toBeVisible();
      await publishCase(page, 'rejected-case');
      await expect(page.getByRole('alert')).toContainText('Stable ID exceeds 100 characters');
      await page.getByRole('button', { name: 'Close form' }).click();
      reject = false; await page.getByRole('button', { name: '＋ New test case' }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
    },
  },
];
