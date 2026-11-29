import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withDatabase } from '../tests/helpers/postgres';
import { fakeHosts } from '../tests/helpers/fake-hosts';
import { readHostReadings, type HostReading } from '../src/hosts';
import { defaultChildRun } from '../src/child-runner';
import { Engine } from '../src/engine';
import { server } from '../src/server';
import { encodeLoopHosts, loopHostsHeader, loopPresenceHeader, loopSupervisionHeader } from '../src/model/loop-presence';
import { coordinationViewHeader } from '../src/server/work-view';

// e2e:workers-shows-shared-machine-once — GY-4245 AC-1: with two factories using one build machine,
// the Workers page at 1280 px and 390 px shows that machine once, naming both factories, and never
// shows a host add instruction for it.

async function plane(context: BrowserContext, label: string) {
  const store = await withDatabase(label);
  await store.init();
  const engine = new Engine(store, 120, 'fixture/factory-alpha');
  engine.gitRunner = null;
  const http = server(engine, [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: 'test-loop' },
  ]);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  await context.route('**/*', async route => {
    const { pathname, search } = new URL(route.request().url());
    await route.fetch(pathname.startsWith('/api/') ? { url: url + pathname + search } : {})
      .then(response => route.fulfill({ response }), () => route.abort('connectionrefused'));
  });
  const close = async () => { await context.unrouteAll(); await new Promise<void>(resolve => http.close(() => resolve())); await store.close(); };
  return { url, close };
}

async function prepareAndRead(label: string) {
  const hosts = await fakeHosts(label, [{ name: 'shared-box' }]);
  await mkdir(join(hosts.root, 'config', 'machine'), { recursive: true });
  const file = join(hosts.root, 'config', 'machine', 'hosts.json');
  await writeFile(file, JSON.stringify([
    { target: 'gy-compute@shared-box', addedAt: '2026-11-28T00:00:00.000Z' },
  ]));
  const run = (command: string, args: string[], options: Parameters<typeof defaultChildRun>[2] = {}) =>
    defaultChildRun(command, args, { ...options, env: { ...process.env, PATH: `${hosts.bin}:${process.env.PATH}` } });
  // Two real factories read the shared machine list; each records itself on the listed machine.
  const first = await readHostReadings([], { file, run, local: 'vishrog', factory: 'factory-alpha' });
  return readHostReadings(first, { file, run, local: 'vishrog', factory: 'factory-beta' });
}

async function seedLoopRead(url: string, readings: HostReading[]) {
  const read = await fetch(`${url}/api/work-snapshot`, { headers: {
    Authorization: 'Bearer test-loop',
    [coordinationViewHeader]: 'coordination',
    [loopPresenceHeader]: '15',
    [loopSupervisionHeader]: 'autonomous',
    [loopHostsHeader]: encodeLoopHosts(readings),
  } });
  expect(read.status).toBe(200);
}

async function openWorkers(page: Page, url: string) {
  const signIn = await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } });
  expect(signIn.status).toBe(200);
  const { code } = await signIn.json() as { code: string };
  await page.goto(`/#sign-in=${code}&work`);
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('navigation', { name: 'Pages in this section' }).getByRole('button', { name: 'Workers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Workers', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:workers-shows-shared-machine-once — Workers shows shared build machine once naming both factories with no host add instruction at ${viewport.width} px`, async ({ page, context }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    const readings = await prepareAndRead(`workers_shared_machine_${viewport.width}`);
    const { url, close } = await plane(context, `workers_shared_machine_${viewport.width}`);
    try {
      await seedLoopRead(url, readings);
      await openWorkers(page, url);
      await page.getByText('Machine details', { exact: true }).click();
      const hosts = page.getByRole('table', { name: 'Hosts' });
      await expect(hosts).toBeVisible({ timeout: 15_000 });

      // The shared machine appears exactly once.
      const sharedRows = hosts.locator('tbody tr[data-host*="shared-box"]');
      await expect(sharedRows).toHaveCount(1);
      const sharedRow = sharedRows.first();
      await expect(sharedRow).toContainText('shared-box');
      await expect(sharedRow.locator('[data-host-factories]')).toContainText('factory-alpha');
      await expect(sharedRow.locator('[data-host-factories]')).toContainText('factory-beta');

      // No host add instruction anywhere on the page.
      const bodyText = await page.locator('body').innerText();
      expect(bodyText.toLowerCase()).not.toContain('host add');

      // No horizontal overflow at this viewport width.
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(width).toBeLessThanOrEqual(viewport.width);
    } finally {
      await page.close();
      await close();
    }
  });
}
