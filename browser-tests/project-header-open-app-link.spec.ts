import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withDatabase } from '../tests/helpers/postgres';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { Engine } from '../src/engine';
import { server } from '../src/server';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { parseRepositoryConfig } from '../src/model-boundary/documentation';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  },
}).trim();

async function repository(config: object) {
  const root = await temporaryDirectory('project-header-open-app');
  const text = JSON.stringify(config);
  parseRepositoryConfig(text);
  git(root, 'init', '-q', '-b', 'main');
  await writeFile(join(root, 'graphyard.json'), text);
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'declare');
  return root;
}

async function plane(context: BrowserContext, root: string) {
  const restoreRoot = pointRepositoryRoot(root);
  const store = await withDatabase(`open_app_header_${Date.now()}`);
  await store.init();
  const engine = new Engine(store, 120, 'fixture/cortex');
  engine.gitRunner = gitRunnerFor(root);
  const http = server(engine, [{ id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' }]);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  await context.route('**/*', async route => {
    const { pathname, search } = new URL(route.request().url());
    await route.fetch(pathname.startsWith('/api/') ? { url: url + pathname + search } : {})
      .then(response => route.fulfill({ response }), () => route.abort('connectionrefused'));
  });
  const close = async () => {
    await context.unrouteAll();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await store.close();
    restoreRoot();
  };
  return { url, close };
}

async function openWork(page: Page, url: string) {
  const signIn = await fetch(`${url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: 'Bearer test-human-operator' } });
  expect(signIn.status).toBe(200);
  const { code } = await signIn.json() as { code: string };
  await page.goto(`/#sign-in=${code}&work`);
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
}

test('e2e:project-header-open-app-link — project header shows Open app link when app.url is set at 1280 and 390 px', async ({ page, context }) => {
  test.setTimeout(90_000);
  const appUrl = 'https://cortexbrain.up.railway.app';
  const root = await repository({ app: { url: appUrl } });
  const { url, close } = await plane(context, root);
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openWork(page, url);
    const header = page.locator('.top-bar');
    await expect(header.locator('.project-name')).toHaveText('fixture/cortex');
    const link = header.locator('[data-open-app]');
    await expect(link).toBeVisible({ timeout: 15_000 });
    await expect(link).toHaveAttribute('href', appUrl);
    await expect(link).toHaveText(/Open app/);
    expect(await header.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(link).toBeVisible();
    expect(await header.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  } finally {
    await page.close();
    await close();
  }
});

test('e2e:project-header-open-app-link — project header shows nothing when app.url is unset', async ({ page, context }) => {
  test.setTimeout(90_000);
  const root = await repository({});
  const { url, close } = await plane(context, root);
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openWork(page, url);
    const header = page.locator('.top-bar');
    await expect(header.locator('.project-name')).toHaveText('fixture/cortex');
    await expect(header.locator('[data-open-app]')).toHaveCount(0);
  } finally {
    await page.close();
    await close();
  }
});
