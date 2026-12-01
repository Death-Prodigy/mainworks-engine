import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { onboardingServe } from '../src/model/onboarding-work';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';

test('e2e:real-app-onboarding — Setup names the placeholder fault and recognizes the real app on main', async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  const root = await temporaryDirectory('real-app-onboarding-browser');
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test' } }).trim();
  git('init', '-q', '-b', 'main');
  const save = async (config: object) => { await writeFile(join(root, 'graphyard.json'), JSON.stringify(config)); git('add', '.'); git('commit', '-qm', 'app declaration'); };
  await save({ e2e: { serve: onboardingServe } });
  const restoreRoot = pointRepositoryRoot(root);
  const { url, close } = await openLivePlane(context, 'real_app_onboarding', { repository: 'owner/Lumina', gitRunner: 'default' });
  try {
    await signInWithLink(page, url, 'setup');
    // GY-3724: the item's text comes from /api/status after sign-in; a loaded gate host spends past the 5 s expect default, so wait as long as the page allows.
    const item = page.locator('[data-setup-item="real-app"]');
    await expect(item).toContainText('owner/Lumina is not onboarded yet', { timeout: VERIFY_TIMEOUT_MS });
    await expect(item).toContainText('Placeholder serve');
    await expect(item).toHaveAttribute('data-done', 'no');
    await expect(item).not.toContainText('Needs you');
    await save({ e2e: { serve: { command: 'node app.js', url: 'http://127.0.0.1:43911/', readySeconds: 30 } }, featureMap: [{ name: 'Home', url: '/', traps: [] }] });
    // A stale working tree must not override main.
    await writeFile(join(root, 'graphyard.json'), JSON.stringify({ e2e: { serve: onboardingServe } }));
    await page.goto(`${baseURL}/#setup`);
    await page.reload();
    await expect(item).toContainText('Project onboarded', { timeout: VERIFY_TIMEOUT_MS });
    await expect(item).toHaveAttribute('data-done', 'yes');
    await expect(item).not.toContainText('not onboarded');
  } finally {
    await close();
    restoreRoot();
  }
});
