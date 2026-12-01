import { test, expect, type Page } from '@playwright/test';
import { encodeLoopCpu, loopCpuHeader, loopPresenceHeader, loopSupervisionHeader } from '../src/model/loop-presence';
import { coordinationViewHeader } from '../src/server/work-view';
import { openLivePlane, signInWithLink } from './signed-in';

// e2e:dispatch-waits-on-cpu-pressure, e2e:dispatch-waits-on-cpu-temperature — GY-3348: on a served dashboard whose loop names the host's
// CPU on its coordination read exactly as `master run` sends it (X-Graphyard-Loop-Cpu beside its
// presence), the Workers page's header shows CPU pressure (avg60), steal and, since GY-3373, the
// hottest CPU sensor —
// both on a desktop viewport and on a phone's, where the header wraps. e2e:hot-host-budget (GY-3401):
// and the test budget each new session gets, with the trial cap halved while the CPU is hot.

/** The loop's coordination read seeding the host CPU figures, exactly as `master run` sends it. */
async function seedLoopRead(url: string) {
  const read = await fetch(`${url}/api/work-snapshot`, { headers: {
    Authorization: 'Bearer test-loop',
    [coordinationViewHeader]: 'coordination', [loopPresenceHeader]: '15', [loopSupervisionHeader]: 'autonomous',
    // The rexera reading (GY-3348's episode): avg60 94 with 12 percent steal; and core's 96C (GY-3373).
    // GY-3401: 9 sessions running on 24 cores, and the cap of 4 trials halved at 96C.
    [loopCpuHeader]: encodeLoopCpu({ avg60: 94, steal: 12, celsius: 96, testBudget: 2, trialCap: { now: 2, full: 4 } }),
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


for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`e2e:dispatch-waits-on-cpu-pressure e2e:dispatch-waits-on-cpu-temperature e2e:hot-host-budget — the Workers page header shows CPU pressure, steal, temperature, test budget and trial cap at ${viewport.width} px`, async ({ page, context }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    const { url, close } = await openLivePlane(context, 'workers_cpu_figures');
    try {
      await seedLoopRead(url);
      await openWorkers(page, url);
      const figures = page.locator('.host-cpu');
      await expect(figures).toBeVisible({ timeout: 15_000 });
      // GY-3485: the header reads how busy and how hot; steal, the test budget and the trial cap sit in Machine details.
      await expect(figures).toHaveText('Machine: 94% busy · 96°C');
      await page.getByText('Machine details', { exact: true }).click();
      const details = page.locator('[data-machine-figures]');
      await expect(details).toContainText('steal 12%');
      await expect(details).toContainText('2 test workers per session');
      await expect(details).toContainText('trials 2 of 4');
    } finally { await page.close(); await close(); }
  });
}
