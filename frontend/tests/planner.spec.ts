import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import type { Algorithm, Result, Scenario } from '../src/types';

// Replay checked real solve results, rather than manufacturing simplified UI
// metrics. The UI preserves the base name when applying an outage, while the
// Python example helper appends an outage label. Normalize that label only.
function fixture(name: string): Result {
  return JSON.parse(readFileSync(new URL(`../../docs/results/${name}.json`, import.meta.url), 'utf8'));
}
const base = fixture('base-gurobi').input;
const results = ['base-gurobi', 'base-greedy', 'short_outage-gurobi', 'short_outage-greedy'].map(name => {
  const result = fixture(name);
  result.input.name = base.name;
  return result;
});
results.push(fixture('crew_limited-branch_and_bound'), fixture('crew_limited-greedy'));
type SolveRequest = { scenario: Scenario; algorithm: Algorithm; solver_time_limit_seconds: number };

async function replayApi(page: Page, mode: 'normal' | 'unavailable' | 'mismatched' = 'normal') {
  const requests: SolveRequest[] = [];
  const unmatched: SolveRequest[] = [];
  await page.route('**/api/examples', route => route.fulfill({ json: [{ id: 'base', scenario: base }] }));
  await page.route('**/api/solve', async route => {
    const request = route.request().postDataJSON() as SolveRequest;
    requests.push(request);
    const saved = results.find(result => result.algorithm === request.algorithm && isDeepStrictEqual(result.input, request.scenario));
    if (!saved) {
      unmatched.push(request);
      await route.fulfill({ status: 500, json: { detail: 'No recorded fixture matches this exact method and input.' } });
      return;
    }
    const response = structuredClone(saved);
    if (mode === 'unavailable' && request.algorithm !== 'greedy') {
      Object.assign(response, { status: 'solver_unavailable', solver: null, solution: null, validation: null,
        error: 'Gurobi is unavailable in this replayed failure case.' });
      await route.fulfill({ status: 503, json: response });
    } else {
      if (mode === 'mismatched' && request.algorithm === 'gurobi') {
        // Deliberately wrong response snapshot: the app must reject it even
        // though the response otherwise resembles a successful solve.
        response.input.capacity[0].available_machine_minutes -= 1;
      }
      await route.fulfill({ json: response });
    }
  });
  return { requests, unmatched };
}

async function runComparison(page: Page, kind: 'original' | 'outage') {
  await page.getByRole('button', { name: /Run comparison/ }).click();
  await expect(page.getByRole('status').filter({ hasText: `Comparison complete for ${kind} scenario.` })).toBeVisible();
}

async function download(page: Page) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: /Download result JSON/ }).click();
  const file = await pending;
  const path = await file.path();
  if (!path) throw new Error('Browser did not save the result download');
  return { filename: file.suggestedFilename(), result: JSON.parse(readFileSync(path, 'utf8')) as Result };
}

test('unsolved outage edits mark saved results stale and cannot rewrite exports or references', async ({ page }) => {
  const api = await replayApi(page);
  await page.goto('/');
  await runComparison(page, 'original');
  const original = await download(page);
  expect(original.result).toEqual(results.find(r => r.algorithm === 'gurobi' && isDeepStrictEqual(r.input, base)));

  await page.getByRole('combobox', { name: 'Cell', exact: true }).selectOption('C3');
  await page.getByRole('combobox', { name: 'First shift', exact: true }).selectOption('5');
  await page.getByRole('combobox', { name: 'Last shift', exact: true }).selectOption('6');
  await page.getByRole('button', { name: 'Apply outage', exact: true }).click();
  await runComparison(page, 'outage');
  const solvedOutage = api.requests[2].scenario;
  expect(solvedOutage.capacity.filter(r => r.available_machine_minutes === 0).map(r => `${r.cell_id}/${r.shift_id}`)).toEqual(['C3/T5', 'C3/T6']);
  expect(api.requests.map(r => r.algorithm)).toEqual(['gurobi', 'greedy', 'gurobi', 'greedy']);
  expect(api.requests[0].scenario).toEqual(api.requests[1].scenario);
  expect(api.requests[2].scenario).toEqual(api.requests[3].scenario);

  await page.getByRole('combobox', { name: 'Last shift', exact: true }).selectOption('10');
  // Changing an outage control alone does not change the applied input.
  await expect(page.getByText('Saved results are stale.', { exact: true })).toBeHidden();
  expect(api.requests).toHaveLength(4);
  await page.getByRole('button', { name: 'Apply outage', exact: true }).click();
  await expect(page.getByText('Saved results are stale.', { exact: true })).toBeVisible();
  const outageCard = page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Outage scenario', exact: true }) });
  await expect(outageCard.getByText('Stale', { exact: true })).toBeVisible();
  expect(api.requests).toHaveLength(4); // Editing is not a hidden solve.
  await page.getByText('Inspect current inputs & model assumptions', { exact: true }).click();
  await page.getByText('Current scenario JSON', { exact: true }).click();
  const current = JSON.parse(await page.getByRole('region', { name: 'Define the scenario' }).locator('pre').innerText()) as Scenario;
  expect(current.capacity.filter(r => r.available_machine_minutes === 0).map(r => `${r.cell_id}/${r.shift_id}`)).toEqual([
    'C3/T5', 'C3/T6', 'C3/T7', 'C3/T8', 'C3/T9', 'C3/T10',
  ]);

  const gurobi = await download(page);
  expect(gurobi.filename).toBe('capacity-plan-outage-gurobi.json');
  expect(gurobi.result).toEqual(results.find(r => r.algorithm === 'gurobi' && isDeepStrictEqual(r.input, solvedOutage)));
  await page.getByRole('button', { name: 'Greedy heuristic', exact: true }).click();
  const greedy = await download(page);
  expect(greedy.filename).toBe('capacity-plan-outage-greedy.json');
  expect(greedy.result).toEqual(results.find(r => r.algorithm === 'greedy' && isDeepStrictEqual(r.input, solvedOutage)));
  expect(greedy.result.solution?.objective).toBe(128);

  await page.getByRole('button', { name: 'Reset input', exact: true }).click();
  await expect(page.getByText('Saved results are stale.', { exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Gurobi MILP', exact: true }).click();
  expect((await download(page)).result).toEqual(original.result);
  await page.getByRole('button', { name: /Inspect outage results/ }).click();
  await expect(page.getByText('Viewing the saved outage reference.', { exact: false })).toBeVisible();
  expect((await download(page)).result).toEqual(gurobi.result);
  expect(api.requests).toHaveLength(4);
  expect(api.unmatched).toEqual([]);
});

test('unavailable Gurobi keeps its diagnostic separate while greedy remains usable', async ({ page }) => {
  const api = await replayApi(page, 'unavailable');
  await page.goto('/');
  await runComparison(page, 'original');
  const details = page.getByRole('region', { name: 'Inspect the plan' });
  await expect(details.getByText('Solver unavailable', { exact: true })).toBeVisible();
  await expect(details.getByText('No accepted plan to display', { exact: true })).toBeVisible();
  await expect(page.getByText('Same input · method comparison', { exact: true })).toBeHidden();
  const failure = await download(page);
  expect(failure.result.status).toBe('solver_unavailable');
  expect(failure.result.solution).toBeNull();
  expect(failure.result.input).toEqual(base);
  await page.getByRole('button', { name: 'Greedy heuristic', exact: true }).click();
  await expect(details.getByText('Heuristic · feasible', { exact: true })).toBeVisible();
  expect((await download(page)).result).toEqual(results.find(r => r.algorithm === 'greedy' && isDeepStrictEqual(r.input, base)));
  expect(api.requests.map(r => r.algorithm)).toEqual(['gurobi', 'greedy']);
  expect(api.unmatched).toEqual([]);
});

test('a response for a different input is rejected without discarding the other method', async ({ page }) => {
  const api = await replayApi(page, 'mismatched');
  await page.goto('/');
  await runComparison(page, 'original');
  const details = page.getByRole('region', { name: 'Inspect the plan' });
  await expect(details.getByRole('alert')).toContainText('The response did not match the requested method and input. It cannot be compared.');
  await expect(page.getByRole('button', { name: /Download result JSON/ })).toBeHidden();
  await expect(page.getByText('Same input · method comparison', { exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Greedy heuristic', exact: true }).click();
  expect((await download(page)).result).toEqual(results.find(r => r.algorithm === 'greedy' && isDeepStrictEqual(r.input, base)));
  expect(api.requests.map(r => r.algorithm)).toEqual(['gurobi', 'greedy']);
  expect(api.unmatched).toEqual([]);
});

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`compatibility and inventory measures remain clear at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await replayApi(page);
    const lookahead = fixture('lookahead-gurobi').input;
    await page.route('**/api/examples', route => route.fulfill({ json: [
      { id: 'base', scenario: base }, { id: 'lookahead', scenario: lookahead },
    ] }));
    await page.goto('/');
    const matrix = page.getByRole('table', { name: /Processing time in minutes per unit/ });
    await expect(matrix).toBeVisible(); // No collapsed input details or solve needed.
    await expect(matrix.getByRole('row')).toHaveCount(4);
    await expect(matrix.getByRole('row').nth(1).getByRole('cell')).toHaveText(['3 operators', '6', '10', '—', '—']);
    await expect(matrix.getByRole('row').nth(3).getByRole('cell')).toHaveText(['4 operators', '—', '7', '12', '15']);
    const compatibility = await matrix.innerText();
    await page.getByRole('button', { name: 'Apply outage', exact: true }).click();
    await expect(matrix).toHaveText(compatibility, { useInnerText: true });
    await page.getByRole('button', { name: 'Reset input', exact: true }).click();
    await runComparison(page, 'original');
    const accumulated = page.locator('.kpi').filter({ has: page.getByText('Accumulated inventory', { exact: true }) });
    const peak = page.locator('.kpi').filter({ has: page.getByText('Peak inventory', { exact: true }) });
    // Hand-summed recorded stock totals by shift: 13,45,48,60,90,55,58,39,55,0.
    // Distinguishes a per-shift sum from a single product maximum or horizon sum.
    await expect(accumulated.locator('strong')).toHaveText('463');
    await expect(peak.locator('strong')).toHaveText('90');
    await page.screenshot({ path: `test-results/dashboard-${viewport.width}.png`, fullPage: true });
    await expect(page.getByText('The same unit counts again for each shift it remains in stock.', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Greedy heuristic', exact: true }).click();
    await expect(accumulated.locator('strong')).toHaveText('0');
    await expect(peak.locator('strong')).toHaveText('0');
    await page.getByRole('combobox', { name: 'Example', exact: true }).selectOption('lookahead');
    await expect(matrix.getByRole('row')).toHaveCount(2);
    await expect(matrix.getByRole('columnheader')).toHaveText(['Cell', 'Crew required', 'A']);
    await expect(matrix.getByRole('row').nth(1).getByRole('cell')).toHaveText(['1 operator', '1']);
    await page.getByRole('combobox', { name: 'Example', exact: true }).selectOption('base');
    await expect(matrix).toHaveText(compatibility, { useInnerText: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}


for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`custom optimizer selection clears comparisons and exports exact results at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const api = await replayApi(page);
    const custom = fixture('crew_limited-branch_and_bound');
    await page.route('**/api/examples', route => route.fulfill({ json: [
      { id: 'base', scenario: base }, { id: 'crew_limited', scenario: custom.input },
    ] }));
    await page.goto('/');
    await expect(page.getByRole('combobox', { name: 'Optimizer', exact: true })).toHaveValue('gurobi');
    await runComparison(page, 'original');
    await page.getByRole('button', { name: 'Apply outage', exact: true }).click();
    await runComparison(page, 'outage');
    await page.getByRole('combobox', { name: 'Optimizer', exact: true }).selectOption('branch_and_bound');
    await expect(page.getByRole('article').getByText('Not run', { exact: true })).toHaveCount(2);
    await expect(page.getByRole('button', { name: /Download result JSON/ })).toBeHidden();
    await expect(page.getByRole('status')).toContainText('Saved comparisons cleared');
    expect(api.requests).toHaveLength(4); // Selection does not trigger a solve.
    await page.getByRole('combobox', { name: 'Example', exact: true }).selectOption('crew_limited');
    await runComparison(page, 'original');
    expect(api.requests.map(request => request.algorithm)).toEqual([
      'gurobi', 'greedy', 'gurobi', 'greedy', 'branch_and_bound', 'greedy',
    ]);
    expect(api.requests[4].scenario).toEqual(api.requests[5].scenario);
    const saved = await download(page);
    expect(saved.filename).toBe('capacity-plan-original-branch_and_bound.json');
    expect(saved.result).toEqual(custom);
    await expect(page.getByText('Custom branch-and-bound exhausted or bounded the search tree', { exact: false })).toBeVisible();
    await expect(page.getByText('Gurobi established the minimum backlog', { exact: false })).toBeHidden();
    await page.getByText('Method details, solver termination & exact input', { exact: true }).click();
    const details = page.locator('.solver-details');
    await expect(details.getByText('Dual simplex (Method=1)', { exact: true })).toBeVisible();
    await expect(details.locator('div').filter({ has: page.getByText('Root LP lower bound', { exact: true }) }).last()).toContainText('1');
    await expect(details.locator('div').filter({ has: page.getByText('LP nodes explored', { exact: true }) }).last()).toContainText('3');
    await expect(details.getByText('Incumbent objective / bound', { exact: true })).toBeVisible();
    await expect(details.getByText('The 10-second custom search budget includes setup', { exact: false })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `test-results/custom-solver-${viewport.width}.png`, fullPage: true });
    await page.getByRole('button', { name: 'Greedy heuristic', exact: true }).click();
    expect((await download(page)).result).toEqual(fixture('crew_limited-greedy'));
    await page.getByRole('combobox', { name: 'Optimizer', exact: true }).selectOption('gurobi');
    await expect(page.getByRole('article').getByText('Not run', { exact: true })).toHaveCount(2);
    await expect(page.getByRole('button', { name: /Download result JSON/ })).toBeHidden();
    expect(api.requests).toHaveLength(6);
    expect(api.unmatched).toEqual([]);
  });
}

test('unavailable custom optimizer preserves diagnostic without a false proof', async ({ page }) => {
  const api = await replayApi(page, 'unavailable');
  const custom = fixture('crew_limited-branch_and_bound');
  await page.route('**/api/examples', route => route.fulfill({ json: [{ id: 'crew_limited', scenario: custom.input }] }));
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Optimizer', exact: true }).selectOption('branch_and_bound');
  await runComparison(page, 'original');
  const details = page.getByRole('region', { name: 'Inspect the plan' });
  await expect(details.getByText('Solver unavailable', { exact: true })).toBeVisible();
  await expect(details.getByText('No accepted plan to display', { exact: true })).toBeVisible();
  await expect(page.getByText('Same input · method comparison', { exact: true })).toBeHidden();
  const saved = await download(page);
  expect(saved.result.algorithm).toBe('branch_and_bound');
  expect(saved.result.solution).toBeNull();
  await page.getByRole('button', { name: 'Greedy heuristic', exact: true }).click();
  expect((await download(page)).result).toEqual(fixture('crew_limited-greedy'));
  expect(api.requests.map(request => request.algorithm)).toEqual(['branch_and_bound', 'greedy']);
});
