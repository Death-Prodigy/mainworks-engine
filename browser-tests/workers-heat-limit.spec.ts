import { test, expect, type Page } from '@playwright/test';
import { encodeLoopCpu, loopCpuHeader, loopPresenceHeader, loopSupervisionHeader } from '../src/model/loop-presence';
import { coordinationViewHeader } from '../src/server/work-view';
import { openLivePlane, signInWithLink } from './signed-in';

// e2e:heat-limit-laptop (GY-3416): the Workers page header beside the sessions carries what a hot
// laptop's loop read — the hottest package or core sensor (96C) and the trial cap halved by the
// heat. Since GY-3501 the reading holds no launch, so no launches-waiting word serves beside them.

/** The loop's coordination read seeding the laptop's reading, exactly as `master run` sends it. */
async function seedLoopRead(url: string) {
  const read = await fetch(`${url}/api/work-snapshot`, { headers: {
    Authorization: 'Bearer test-loop',
    [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '15', [loopSupervisionHeader]: 'autonomous',
    // The operator's reading (GY-3416's episode): package 95C, core 16 at 96C, against a 105C
    // critical — over the 85C limit, so the cap of 4 trials is halved; the heat holds no launch.
    [loopCpuHeader]: encodeLoopCpu({ avg60: 20, steal: 0, celsius: 96, trialCap: { now: 2, full: 4 } }),
  } });
  expect(read.status).toBe(200);
}

async function openWorkers(page: Page, url: string) {
  await signInWithLink(page, url);
  await expect(page.getByRole('heading', { name: 'Work', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('navigation', { name: 'Pages in this section' }).getByRole('button', { name: 'Workers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Workers', exact: true, level: 1 })).toBeVisible({ timeout: 15_000 });
}

test('e2e:heat-limit-laptop — the Workers page header shows the laptop\'s hot reading and the halved trial cap', async ({ page, context }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const { url, close } = await openLivePlane(context, 'workers_heat_limit', { repository: 'fixture/laptop' });
  try {
    await seedLoopRead(url);
    await openWorkers(page, url);
    const figures = page.locator('.host-cpu');
    await expect(figures).toBeVisible({ timeout: 15_000 });
    await expect(figures).toContainText('96°C');
    await page.getByText('Machine details', { exact: true }).click();
    await expect(page.locator('[data-machine-figures]')).toContainText('trials 2 of 4');
  } finally { await page.close(); await close(); }
});
