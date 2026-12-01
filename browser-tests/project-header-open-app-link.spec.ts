import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { parseRepositoryConfig } from '../src/model-boundary/documentation';
import { openLivePlane, signInWithLink } from './signed-in';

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
  const { url, close } = await openLivePlane(context, `open_app_header_${Date.now()}`, { repository: 'fixture/cortex', gitRunner: gitRunnerFor(root) });
  return { url, close: async () => { await close(); restoreRoot(); } };
}

async function openWork(page: Page, url: string) {
  await signInWithLink(page, url);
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
