import { test, expect, type Page } from '@playwright/test';
import { applyRegistryMutation } from '../src/model-boundary/registry.js';
import { emptyRegistry, fleetView, foldObservations, proposedRuntimes, type AgentRegistry } from '../src/model/registry';

const LOGIN_HOME = 'login-host-a';
const OTHER_HOST = 'lead-host-b';
const NOW = Date.parse('2026-11-28T12:00:00Z');
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function buildRegistry(reachable: boolean): AgentRegistry {
  let doc = applyRegistryMutation(emptyRegistry(), 'apply', {
    runtimes: [
      ...proposedRuntimes.filter(r => ['claude', 'codex', 'pi', 'muse'].includes(r.name)),
      { name: 'agy', launch: { kind: 'agy', args: [], environment: {}, homeVariable: 'AGY_HOME', modelFlag: '--model', toolsFlag: null, login: null, loginFile: null } },
    ],
    models: [
      { name: 'opus', id: 'claude-opus-4-6' },
      { name: 'gpt', id: 'gpt-5.4' },
      { name: 'glm', id: 'zai/glm-5.1' },
    ],
    accounts: [
      { name: 'claude-a', runtime: 'claude', model: 'opus', credential: { host: LOGIN_HOME, home: '/home/owner/.coding_agents/claude-a' } },
      { name: 'codex-a', runtime: 'codex', model: 'gpt', credential: { host: OTHER_HOST, home: '/home/owner/.coding_agents/codex-a' } },
      { name: 'pi-a', runtime: 'pi', model: 'glm', credential: { host: LOGIN_HOME, home: '/home/owner/.coding_agents/pi-a' } },
      { name: 'pi-b', runtime: 'pi', model: 'glm', credential: { host: OTHER_HOST, home: '/home/owner/.coding_agents/pi-b' } },
      { name: 'muse-a', runtime: 'muse', model: 'opus', credential: { host: LOGIN_HOME, home: '/home/owner/.coding_agents/muse-a' } },
      { name: 'agy-a', runtime: 'agy', model: 'opus', credential: { host: LOGIN_HOME, home: '/home/owner/.coding_agents/agy-a' } },
    ],
    roles: [
      { name: 'worker', accounts: ['claude-a', 'codex-a', 'pi-a', 'pi-b', 'muse-a', 'agy-a'], concurrency: 4 },
      { name: 'master', accounts: ['claude-a'], concurrency: 1 },
    ],
    reason: 'login home browser fixture',
  }, { actor: 'operator', at: at(-60_000) }).registry;

  doc = applyRegistryMutation(doc, 'login-home.set', {
    loginHome: { host: LOGIN_HOME, target: 'http://100.64.0.1:4395' },
    reason: 'name login home',
  }, { actor: 'operator', at: at(-50_000) }).registry;

  foldObservations(doc, {
    host: OTHER_HOST,
    observations: [],
    loginHomeReachable: reachable
      ? { host: LOGIN_HOME, reachable: true, error: null, factory: 'factory-alpha', factories: ['factory-alpha', 'factory-beta'] }
      : { host: LOGIN_HOME, reachable: false, error: 'connect ECONNREFUSED', factories: ['factory-alpha', 'factory-beta'] },
  }, { actor: 'lead-b', at: at(-10_000) });

  return doc;
}

async function openAgents(page: Page, reachable: boolean) {
  const posted: { path: string; body: Record<string, unknown> }[] = [];
  const view = fleetView(buildRegistry(reachable), NOW);
  const late = Number(process.env.BROWSER_BURST_LATE_LOAD_MS ?? 0);
  let lateLogged = false;
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (route.request().headers().authorization !== 'Bearer browser-fixture') return route.fulfill({ status: 401, json: { error: 'Rejected' } });
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      posted.push({ path: url.pathname, body });
      return route.fulfill({ json: { id: '00000000-0000-4000-8000-000000000001', host: body.host, provider: body.provider, state: 'pending' } });
    }
    if (url.pathname === '/api/agent-registry') {
      if (late) {
        if (!lateLogged) { lateLogged = true; console.log(`agents-page-shows-login-home: late load ${late} ms`); }
        await new Promise(resolve => setTimeout(resolve, late));
      }
      return route.fulfill({ json: view });
    }
    if (url.pathname === '/api/agent-registry/connect') return route.fulfill({ json: { connects: [] } });
    if (url.pathname === '/api/agent-registry/connect/providers') return route.fulfill({ json: { providers: [{ id: 'claude', label: 'Claude', kind: 'subscription', tier: 'strong', help: 'Claude subscription' }] } });
    if (url.pathname === '/api/agent-registry/connect/host-key') {
      if (late) await new Promise(resolve => setTimeout(resolve, late));
      return route.fulfill({ json: { hosts: [{ host: OTHER_HOST, registeredAt: at(-60_000) }, { host: LOGIN_HOME, registeredAt: at(-60_000) }] } });
    }
    if (url.pathname.endsWith('/status')) return route.fulfill({ json: { actor: { id: 'fixture', role: 'admin' }, github: true, reviewProviders: ['github'], repository: 'fixture/repository', jobs: [], ...(late ? {} : { fleet: view }) } });
    if (url.pathname.endsWith('/work-snapshot')) return route.fulfill({ json: { work: [], now: new Date(NOW).toISOString(), jobs: [] } });
    return route.fulfill({ json: [] });
  });
  await page.goto('/?sign-in#work');
  await page.getByLabel('Access token').fill('browser-fixture');
  await page.getByRole('button', { name: 'Open control plane' }).click();
  const settingsLink = page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true });
  await settingsLink.waitFor({ state: 'visible' });
  const agentsLoaded = Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/agent-registry' && response.request().method() === 'GET'),
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/agent-registry/connect/providers'),
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/agent-registry/connect/host-key'),
  ]);
  await settingsLink.click();
  await page.getByRole('navigation', { name: 'Pages in this section' }).getByRole('button', { name: 'Agents', exact: true }).click();
  await agentsLoaded;
  await expect(page.getByRole('heading', { name: 'Agents', level: 1 })).toBeVisible();
  return { posted };
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }] as const) {
  test(`e2e:agents-page-shows-login-home — Settings → Agents at ${viewport.width}px shows login home and factories once, pi/muse/agy placement, Connect at login home, and no horizontal scroll`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const { posted } = await openAgents(page, true);
    const main = page.getByRole('main');

    // No horizontal overflow at 1280 or 390 px.
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    expect(fits, `no horizontal scroll at ${viewport.width}px`).toBe(true);

    // Login home and derived factories shown once above the table.
    const summary = main.locator(`[data-login-home="${LOGIN_HOME}"]`);
    await expect(summary).toBeVisible();
    await expect(summary).toContainText(LOGIN_HOME);
    await expect(summary).toContainText('factory-alpha');
    await expect(summary).toContainText('factory-beta');

    // Each account appears once; table does not repeat factory list or login home hostname.
    const table = main.getByRole('table', { name: 'Accounts at a glance' });
    await expect(table.locator('[data-account-row]')).toHaveCount(6);
    await expect(table).not.toContainText('factory-alpha');
    await expect(table.locator('[data-account-row="claude-a"]')).toContainText('Login home');
    await expect(table.locator('[data-account-row="claude-a"]')).not.toContainText(LOGIN_HOME);
    await expect(table.locator('[data-account-row="codex-a"]')).toContainText(OTHER_HOST);

    // Pi, muse and agy list where they can run, without repeating another host's name in Runs.
    for (const name of ['pi-a', 'muse-a', 'agy-a']) {
      await expect(table.locator(`[data-account-row="${name}"]`)).toContainText('Lead machines only (not build machines)');
    }
    const piBRow = table.locator('[data-account-row="pi-b"]');
    await expect(piBRow).toContainText('This machine only (not build machines)');
    const piBText = await piBRow.innerText();
    expect(piBText.split(OTHER_HOST).length - 1, `pi-b names ${OTHER_HOST} once (Login only): ${piBText}`).toBe(1);

    // Connect an account signs in at the login home by default.
    await main.locator('[data-connect-account]').click();
    await main.locator('[data-pick-provider="claude"]').click();
    await expect(main.locator('[data-connect-wizard] select[name="host"]')).toHaveValue(LOGIN_HOME);
    await main.locator('[data-connect-submit]').click();
    await expect.poll(() => posted.some(entry => entry.path === '/api/agent-registry/connect' && entry.body.host === LOGIN_HOME)).toBe(true);

    // Advanced -> Set login home form uses generic placeholders and has no manual factories field.
    const advanced = main.locator('details.advanced');
    await advanced.locator('summary').click();
    const form = advanced.getByRole('form', { name: 'Set login home' });
    await expect(form).toBeVisible();
    await expect(form.locator('input[name="factories"]')).toHaveCount(0);
    const hostPlaceholder = await form.locator('input[name="host"]').getAttribute('placeholder');
    expect(hostPlaceholder ?? '').not.toMatch(/vishrog/i);
  });
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }] as const) {
  test(`e2e:agents-page-shows-login-home — unreachable login home at ${viewport.width}px shows one host mention, a next step, and no false not logged in`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openAgents(page, false);
    const main = page.getByRole('main');
    const alert = main.locator('[data-login-home-unreachable]');
    await expect(alert).toBeVisible();
    const text = await alert.innerText();
    expect(text.split(LOGIN_HOME).length - 1, `host named once in alert: ${text}`).toBe(1);
    expect(text).toMatch(/login-home serve|tailnet/i);
    const codeDisplay = await alert.locator('code').evaluate(el => getComputedStyle(el).display);
    expect(codeDisplay, 'command inside unreachable alert stays inline').toBe('inline');
    const claudeRow = main.locator('[data-account-row="claude-a"]');
    await expect(claudeRow).toContainText('login home unreachable');
    await expect(claudeRow).not.toContainText(LOGIN_HOME);
    await expect(claudeRow).not.toContainText('not logged in');
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    expect(fits, `no horizontal scroll at ${viewport.width}px in unreachable state`).toBe(true);
  });
}
