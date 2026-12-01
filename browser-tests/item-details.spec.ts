import { test, expect } from '@playwright/test';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openSignedIn } from './signed-in';

// GY-2011: an item page opens on its plain summary and folds description and criteria under Details.

const now = '2026-01-01T00:00:00Z';
const work = [
  { dependencies: [], scenarioRequirements: [], id: 'w-api', key: 'GY-10', title: 'Signup API', summary: 'The signup API answers.', description: 'Full API detail.', type: 'feature', priority: 1, stage: 'ready', stageEnteredAt: now, ready: true, policy: { review: true, checks: ['test'] }, policyRevision: 1, revision: 1, violations: [], workspaces: [], criteria: [{ id: 'AC-1', text: 'API works', proofs: ['unit:api'] }], evidence: [], gates: [] },
];

test('integration:item-details — an item page opens on its plain summary and folds Details', async ({ page }) => {
  // GY-3798: a loaded batch-gate host can spend past the 5 s expect default (and near 30 s) on sign-in alone.
  test.setTimeout(2 * VERIFY_TIMEOUT_MS);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSignedIn(page, { work, now });
  await expect(page.getByRole('heading', { name: 'Work', exact: true })).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });

  await page.getByRole('link', { name: /Signup API.*GY-10/ }).click();
  const item = page.locator('article.item-page');
  await expect(item.locator('[data-plain-summary="true"]')).toHaveText('The signup API answers.');
  await item.getByRole('tab', { name: 'Details' }).click();
  const details = item.locator('.item-details-fold');
  await expect(details).toBeVisible();
  await expect(details).not.toHaveAttribute('open', '');
  await expect(details.locator('.item-description')).toBeHidden();
  await details.locator(':scope > summary').click();
  await expect(details).toHaveAttribute('open', '');
  await expect(details.locator('.item-description')).toHaveText('Full API detail.');
  await expect(details.getByRole('region', { name: 'Requirements' })).toContainText('API works');
  // GY-3551: each criterion shows with its id, so an operator can follow each criterion's repair.
  await expect(details.getByText('AC-1 · API works', { exact: true })).toBeVisible();
});
