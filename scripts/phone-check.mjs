// Phone-size check of Anker's main flow, for a THROWAWAY instance (never prod: it creates tasks,
// starts a workday and changes timer settings).
//
// What it does: seeds three tasks and a plan through the API, then in a 390 × 844 phone
// viewport walks Now → Start → Focus → time's up → Done → Break ("After the break" + Start it
// now) → the next task, plus Now with steps, Settings, Plan, Inbox and Now in light mode. It
// saves a PNG of each screen and prints PASS/FAIL lines (sideways scroll, tap targets under
// 44px, whether a screen fits without scrolling, and the flow checks).
//
// Playwright isn't a dependency of Anker (the default answer is "write the 20 lines instead").
// Run it from anywhere `playwright` resolves, e.g. on alpha:
//   docker build -f docker/Dockerfile -t anker-ux:test .
//   docker run -d --name anker-ux-test -p 127.0.0.1:3999:3000 -v /tmp/anker-ux-data:/data anker-ux:test
//   mkdir -p /tmp/pw/node_modules && ln -sfn ~/projects/ee-course/node_modules/playwright* /tmp/pw/node_modules/
//   cp scripts/phone-check.mjs /tmp/pw/ && node /tmp/pw/phone-check.mjs http://127.0.0.1:3999 /tmp/anker-shots
//   docker rm -f anker-ux-test && docker rmi anker-ux:test && rm -rf /tmp/anker-ux-data /tmp/pw
// It takes about two minutes, because it waits out a real 1-minute block.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const [base, out] = process.argv.slice(2);
if (!base || !base.includes('127.0.0.1'))
  throw new Error('Pass the throwaway instance URL (127.0.0.1)');
mkdirSync(out, { recursive: true });
const results = [];
const check = (name, ok, detail = '') =>
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);

const api = async (method, path, body) => {
  const r = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
};

await api('PATCH', '/api/settings', { focusMinutes: 1, breakMinutes: 5 });
await api('POST', '/api/workday/start');
const a = await api('POST', '/api/tasks', { title: 'Write the quarterly report' });
const b = await api('POST', '/api/tasks', { title: 'Book the dentist for George' });
const c = await api('POST', '/api/tasks', { title: 'Draft the project update' });
await api('POST', `/api/tasks/${c.id}/steps`, {
  texts: ["Open last week's notes", 'Write three bullet points', 'Send it to the team'],
});
await api('PUT', '/api/plan', { taskIds: [a.id, b.id] });
await api('POST', `/api/tasks/${a.id}/current`);

const browser = await chromium.launch();
const errors = [];
async function phone(colorScheme = 'dark') {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme,
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  return page;
}
async function layout(page, name) {
  const m = await page.evaluate(() => {
    const over = document.documentElement.scrollWidth > window.innerWidth + 1;
    const small = [...document.querySelectorAll('button, a.button, input')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return (
          r.width > 0 &&
          r.height > 0 &&
          getComputedStyle(el).visibility !== 'hidden' &&
          getComputedStyle(el).opacity !== '0' &&
          r.height < 44
        );
      })
      .map((el) =>
        (el.textContent || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 30),
      );
    const fits = document.documentElement.scrollHeight <= window.innerHeight + 1;
    return { over, small, fits };
  });
  check(`${name}: no sideways scroll`, !m.over);
  check(`${name}: tap targets >= 44px`, m.small.length === 0, m.small.join(', '));
  check(`${name}: fits one phone screen without scrolling`, m.fits);
  await page.screenshot({ path: `${out}/${name}.png` });
}

const page = await phone();
await page.goto(base + '/');
await page.getByRole('button', { name: /^Start · 1 min/ }).waitFor();
await layout(page, '1-now-as-is');
await page.getByRole('button', { name: /^Start · 1 min/ }).click();
await page.getByRole('timer').waitFor();
await layout(page, '2-focus-running');
await page.getByText("Time's up. How did it go?").waitFor({ timeout: 90_000 });
await layout(page, '3-focus-times-up');
await page.getByRole('button', { name: 'Done', exact: true }).click();
await page
  .getByText('Task done.')
  .waitFor({ timeout: 5000 })
  .then(
    () => check('done moment says "Task done."', true),
    () => check('done moment says "Task done."', false),
  );
await page.getByText('After the break').waitFor({ timeout: 10_000 });
await page.waitForTimeout(1500);
check(
  'break shows the next planned task',
  await page.getByText('Book the dentist for George').isVisible(),
);
await layout(page, '4-break-with-next');
await page.getByRole('button', { name: 'Start it now' }).click();
// The Break screen has a timer too, so wait for the next task's heading on Focus instead.
await page
  .getByRole('heading', { name: 'Book the dentist for George' })
  .waitFor({ timeout: 10_000 })
  .catch(() => {});
check(
  'Start it now runs a block on the next task',
  await page.getByRole('heading', { name: 'Book the dentist for George' }).isVisible(),
);
const st = await api('GET', '/api/state');
check('break ended on the server', st.break === null && st.block !== null);
const ta = await api('GET', `/api/tasks/${a.id}`);
check('as-is task marked done', ta.status === 'done');
await layout(page, '5-focus-next-task');

// A task with real steps, then the other screens.
await api('POST', `/api/blocks/${st.block.id}/finish`, { outcome: 'abandoned' });
await api('POST', `/api/tasks/${c.id}/current`);
await page.goto(base + '/');
await page.getByRole('button', { name: /^Start · 1 min/ }).waitFor();
await layout(page, '6-now-step');
await page.goto(base + '/#settings');
await page.getByText("Show what's next during a break").waitFor();
await page.screenshot({ path: `${out}/7-settings.png`, fullPage: true });
await page.goto(base + '/#plan');
await page.waitForTimeout(800);
await layout(page, '8-plan');
await page.goto(base + '/#inbox');
await page.waitForTimeout(800);
await layout(page, '9-inbox');

const light = await phone('light');
await light.goto(base + '/');
await light.getByRole('button', { name: /^Start · 1 min/ }).waitFor();
await layout(light, '10-now-step-light');

await browser.close();
check('no page or console errors', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(results.join('\n'));
