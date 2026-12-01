import { test, expect, type Page } from '@playwright/test';
import { installApiFixture, signIn } from './signed-in';

// GY-3306: the browser tab names the project the dashboard serves, so an operator's tabs tell
// installs apart. Two distinct configured identities each keep Mainworks · OWNER/REPO as the document
// title through navigation and reload; Mainworks stands until the identity loads — and returns
// after sign-out — never undefined and never a stale other project's name.
const install = (page: Page, repository: () => string) => installApiFixture(page, { board: true, status: () => ({ repository: repository() }) });

// GY-3430: the dashboard's first render after sign-in or a reload is CPU-bound; on a loaded trial host it
// took past the 5 s default (the page painted no frame for seconds), so those waits allow the suite's settled time.
const settled = { timeout: 15_000 };

const open = async (page: Page) => {
  // The sign-in page is the pre-identity state: the plain fallback every install shares.
  await page.goto('/?sign-in#work');
  await expect(page).toHaveTitle('Mainworks');
  await signIn(page, null);
};

/** What one install's tab owes everywhere: its own project's title, on every page and after a reload. */
async function tabNamesTheProject(page: Page, repository: string) {
  const title = `Mainworks · ${repository}`;
  await expect(page.locator('.top-bar .project-name')).toHaveText(repository, settled);
  await expect(page).toHaveTitle(title);
  for (const [place, heading] of [['Settings', 'Agents'], ['Work', 'Work']] as const) {
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: place, exact: true }).click();
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
    await expect(page).toHaveTitle(title);
  }
  const item = 'Cut the documentation to a short set';
  await page.getByRole('link', { name: item }).first().click();
  await expect(page.getByRole('heading', { name: item, level: 1 })).toBeVisible();
  await expect(page).toHaveTitle(title);
  await page.getByRole('button', { name: '← Back' }).click();
  // A reload restarts from the page's own Mainworks fallback and lands on the same project again.
  await page.reload();
  await expect(page.locator('.top-bar .project-name')).toHaveText(repository, settled);
  await expect(page).toHaveTitle(title);
}

for (const repository of ['cryptob1/graphyard', 'cryptob1/hello-huck']) {
  test(`the tab names ${repository} through navigation and reload`, async ({ page }) => {
    await install(page, () => repository);
    await open(page);
    await tabNamesTheProject(page, repository);
  });
}

test('the title follows the served identity, never a stale project, and sign-out returns to the fallback', async ({ page }) => {
  let repository = 'cryptob1/graphyard';
  await install(page, () => repository);
  await open(page);
  await expect(page).toHaveTitle('Mainworks · cryptob1/graphyard', settled);
  // The same tab, served the other install's identity: the title replaces the old project.
  repository = 'cryptob1/hello-huck';
  await page.reload();
  await expect(page.locator('.top-bar .project-name')).toHaveText(repository, settled);
  await expect(page).toHaveTitle('Mainworks · cryptob1/hello-huck');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByLabel('Access token')).toBeVisible();
  await expect(page).toHaveTitle('Mainworks');
});
