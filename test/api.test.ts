import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AppState,
  Block,
  Break,
  FinishResult,
  Settings,
  Status,
  Step,
  Task,
  Today,
} from '../src/shared/api.ts';
import { buildApp } from '../src/server/app.ts';
import type { Config } from '../src/server/config.ts';
import { openDb, type Db } from '../src/server/db/db.ts';

const config: Config = {
  port: 0,
  host: '127.0.0.1',
  dataDir: '',
  tz: 'Pacific/Auckland',
  cutoff: '04:00',
  focusSeconds: 25 * 60,
};

let db: Db;
let app: FastifyInstance;
let clock: Date;

const advance = (minutes: number) => {
  clock = new Date(clock.getTime() + minutes * 60_000);
};

async function call<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  body?: object,
) {
  const res = await app.inject({ method, url, payload: body });
  return { status: res.statusCode, body: (res.body ? res.json() : null) as T };
}

beforeEach(async () => {
  clock = new Date('2026-09-24T21:00:00.000Z'); // 09:00 NZST, Fri 25 Sep
  db = openDb(':memory:');
  app = await buildApp({ db, config, now: () => clock });
});

afterEach(async () => {
  await app.close();
  db.close();
});

async function setUpCurrentTask(steps: string[]): Promise<Task> {
  const { body: task } = await call<Task>('POST', '/api/tasks', { title: 'Write report' });
  if (steps.length > 0) await call('POST', `/api/tasks/${task.id}/steps`, { texts: steps });
  await call('POST', `/api/tasks/${task.id}/current`);
  return task;
}

describe('the core loop', () => {
  it('shows only the first open step and advances on done', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['Open the doc', 'Write the first heading', 'Write one sentence']);

    let { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.mode).toBe('on');
    expect(state.currentStep?.text).toBe('Open the doc');
    expect(JSON.stringify(state)).not.toContain('Write the first heading');

    const { body: block } = await call<Block>('POST', '/api/blocks');
    expect(block.endsAt).toBe('2026-09-24T21:25:00.000Z');
    advance(25);
    await call('POST', `/api/blocks/${block.id}/finish`, { outcome: 'done' });

    ({ body: state } = await call<AppState>('GET', '/api/state'));
    expect(state.currentStep?.text).toBe('Write the first heading');
    expect(state.block).toBeNull();
  });

  it('keep going opens a fresh block on the same step', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['Open the doc']);
    const { body: first } = await call<Block>('POST', '/api/blocks');
    advance(26);
    const { body } = await call<{ next: Block }>('POST', `/api/blocks/${first.id}/finish`, {
      outcome: 'keep_going',
    });
    expect(body.next.stepId).toBe(first.stepId);
    expect(body.next.startedAt).toBe(clock.toISOString());
  });

  it('stuck: a smaller first move goes in front of the current step', async () => {
    await call('POST', '/api/workday/start');
    const task = await setUpCurrentTask(['Write the intro', 'Write the summary']);
    const { body: state } = await call<AppState>('GET', '/api/state');
    const stuckId = state.currentStep!.id;
    await call('POST', `/api/tasks/${task.id}/steps`, {
      text: 'Open the doc and type one sentence',
      beforeStepId: stuckId,
    });
    const { body: after } = await call<AppState>('GET', '/api/state');
    expect(after.currentStep?.text).toBe('Open the doc and type one sentence');
    const { body: steps } = await call<Step[]>('GET', `/api/tasks/${task.id}/steps`);
    expect(steps.map((s) => s.text)).toEqual([
      'Open the doc and type one sentence',
      'Write the intro',
      'Write the summary',
    ]);
    expect(steps[0]!.parentStepId).toBe(stuckId);
  });

  it('stuck and skipped: the step goes behind the other open steps', async () => {
    await call('POST', '/api/workday/start');
    const task = await setUpCurrentTask(['Draft intro', 'Find figures', 'Send it']);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    advance(25);
    await call('POST', `/api/blocks/${block.id}/finish`, { outcome: 'stuck', deferStep: true });
    const { body: steps } = await call<Step[]>('GET', `/api/tasks/${task.id}/steps`);
    expect(steps.map((s) => s.text)).toEqual(['Find figures', 'Send it', 'Draft intro']);
    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.currentStep?.text).toBe('Find figures');
  });

  it('stuck and skipped: an only open step stays, and the switch turns it off', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['Draft intro', 'Send it']);
    await call('PATCH', '/api/settings', { skipDefers: false });
    let { body: block } = await call<Block>('POST', '/api/blocks');
    await call('POST', `/api/blocks/${block.id}/finish`, { outcome: 'stuck', deferStep: true });
    let { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.currentStep?.text).toBe('Draft intro');

    await call('PATCH', '/api/settings', { skipDefers: true });
    ({ body: block } = await call<Block>('POST', '/api/blocks'));
    await call('POST', `/api/blocks/${block.id}/finish`, { outcome: 'done' });
    ({ body: block } = await call<Block>('POST', '/api/blocks'));
    await call('POST', `/api/blocks/${block.id}/finish`, { outcome: 'stuck', deferStep: true });
    ({ body: state } = await call<AppState>('GET', '/api/state'));
    expect(state.currentStep?.text).toBe('Send it');
  });

  it('starts a task that has no steps as its own single step', async () => {
    await call('POST', '/api/workday/start');
    const task = await setUpCurrentTask([]);
    let { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.currentTask?.hasSteps).toBe(false);
    expect(state.currentStep).toBeNull();

    const { body: block } = await call<Block>('POST', '/api/blocks');
    expect(block.stepText).toBe('Write report');
    advance(25);
    const { body: result } = await call<FinishResult>('POST', `/api/blocks/${block.id}/finish`, {
      outcome: 'done',
    });

    // Its one step was the task itself, so Done closes the task: no "That task is clear" stop.
    expect(result.taskDone).toBe(true);
    ({ body: state } = await call<AppState>('GET', '/api/state'));
    expect(state.currentTask).toBeNull();
    const { body: closed } = await call<Task>('GET', `/api/tasks/${task.id}`);
    expect(closed.status).toBe('done');
    const again = await call<{ error: { code: string } }>('POST', '/api/blocks');
    expect(again.body.error.code).toBe('no_current_step');
  });

  it('keeps a task with real steps open when its last step is done', async () => {
    await call('POST', '/api/workday/start');
    const task = await setUpCurrentTask(['Write report']);
    await call('POST', `/api/tasks/${task.id}/steps`, { text: 'Send it' });
    for (let i = 0; i < 2; i++) {
      const { body: block } = await call<Block>('POST', '/api/blocks');
      const { body: result } = await call<FinishResult>('POST', `/api/blocks/${block.id}/finish`, {
        outcome: 'done',
      });
      expect(result.taskDone).toBe(false);
    }
    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.currentTask?.id).toBe(task.id);
    expect(state.currentStep).toBeNull();
  });

  it('breaks down a task mid-block: a real first step replaces the title', async () => {
    await call('POST', '/api/workday/start');
    const task = await setUpCurrentTask([]);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    advance(3);
    await call('POST', `/api/blocks/${block.id}/finish`, { outcome: 'abandoned' });
    await call('POST', `/api/tasks/${task.id}/steps`, {
      text: 'Open the doc',
      beforeStepId: block.stepId,
    });
    await call('PATCH', `/api/steps/${block.stepId}`, { status: 'replaced' });

    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.currentStep?.text).toBe('Open the doc');
    expect(state.break).toBeNull();
    const { body: steps } = await call<Step[]>('GET', `/api/tasks/${task.id}/steps`);
    expect(steps.filter((s) => s.status === 'todo').map((s) => s.text)).toEqual(['Open the doc']);
  });

  it('refuses to start a block with no open workday', async () => {
    await setUpCurrentTask(['Open the doc']);
    const res = await call<{ error: { code: string } }>('POST', '/api/blocks');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('workday_not_started');
  });

  it('reorders steps', async () => {
    const task = await setUpCurrentTask(['A', 'B', 'C']);
    const { body: steps } = await call<Step[]>('GET', `/api/tasks/${task.id}/steps`);
    await call('PATCH', `/api/steps/${steps[2]!.id}`, { position: 0 });
    const { body: after } = await call<Step[]>('GET', `/api/tasks/${task.id}/steps`);
    expect(after.map((s) => s.text)).toEqual(['C', 'A', 'B']);
  });
});

describe('breaks and timers', () => {
  async function runBlock(outcome: 'done' | 'stuck' | 'keep_going', minutes = 25) {
    const { body: state } = await call<AppState>('GET', '/api/state');
    const block = state.block ?? (await call<Block>('POST', '/api/blocks')).body;
    advance(minutes);
    return (await call<FinishResult>('POST', `/api/blocks/${block.id}/finish`, { outcome })).body;
  }

  it('done at time up starts a short break, which ends by itself', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A', 'B']);
    const result = await runBlock('done');
    expect(result.break?.kind).toBe('short');
    expect(result.break?.endsAt).toBe(new Date(clock.getTime() + 5 * 60_000).toISOString());

    let { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.break?.id).toBe(result.break?.id);
    advance(5);
    ({ body: state } = await call<AppState>('GET', '/api/state'));
    expect(state.break).toBeNull();
    expect(state.currentStep?.text).toBe('B');
    expect(state.block).toBeNull();
  });

  it('stopping early or keeping going does not start a break', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A', 'B']);
    expect((await runBlock('keep_going')).break).toBeNull();
    expect((await runBlock('done', 10)).break).toBeNull();
  });

  it('an early Done can ask for a break', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A', 'B']);
    const block = (await call<Block>('POST', '/api/blocks')).body;
    advance(10);
    const { body } = await call<FinishResult>('POST', `/api/blocks/${block.id}/finish`, {
      outcome: 'done',
      takeBreak: true,
    });
    expect(body.break?.kind).toBe('short');
    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.currentStep?.text).toBe('B');
    expect(state.break?.id).toBe(body.break?.id);
  });

  it('every fourth block earns a longer break', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A', 'B', 'C', 'D', 'E', 'F']);
    const kinds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { break: brk } = await runBlock('done');
      kinds.push(brk!.kind);
      await call('POST', `/api/breaks/${brk!.id}/end`);
    }
    expect(kinds).toEqual(['short', 'short', 'short', 'long', 'short']);
  });

  it('keep going blocks count towards the longer break', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A']);
    await runBlock('keep_going');
    await runBlock('keep_going');
    await runBlock('keep_going');
    expect((await runBlock('done')).break?.kind).toBe('long');
  });

  it('+5 min extends a running block and a running break, but not a finished one', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A', 'B']);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    advance(20);
    const { body: longer } = await call<Block>('POST', `/api/blocks/${block.id}/extend`);
    expect(longer.plannedSeconds).toBe(30 * 60);
    advance(10);
    const late = await call<{ error: { code: string } }>('POST', `/api/blocks/${block.id}/extend`);
    expect(late.status).toBe(409);

    const { body: result } = await call<FinishResult>('POST', `/api/blocks/${block.id}/finish`, {
      outcome: 'done',
    });
    const { body: brk } = await call<Break>('POST', `/api/breaks/${result.break!.id}/extend`);
    expect(brk.plannedSeconds).toBe(10 * 60);
  });

  it('moving the end time resizes a running block, within limits', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A']);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    const at = (minutes: number) => new Date(clock.getTime() + minutes * 60_000).toISOString();
    advance(10);
    const { body: moved } = await call<Block>('PATCH', `/api/blocks/${block.id}`, {
      endsAt: at(30),
    });
    expect(moved.plannedSeconds).toBe(40 * 60);
    expect(moved.endsAt).toBe(at(30));
    const { body: shorter } = await call<Block>('PATCH', `/api/blocks/${block.id}`, {
      endsAt: at(5),
    });
    expect(shorter.plannedSeconds).toBe(15 * 60);
    for (const bad of [at(-1), at(0.5), at(4 * 60)]) {
      const res = await call<{ error: { code: string } }>('PATCH', `/api/blocks/${block.id}`, {
        endsAt: bad,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('bad_end_time');
    }
    expect((await call('PATCH', `/api/blocks/${block.id}`, { endsAt: 'soon' })).status).toBe(400);
    advance(6);
    expect((await call('PATCH', `/api/blocks/${block.id}`, { endsAt: at(10) })).status).toBe(409);
  });

  it('pause freezes a block and resume carries on with the time left', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A']);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    advance(10);
    const { body: paused } = await call<Block>('POST', `/api/blocks/${block.id}/pause`);
    expect(paused.pausedAt).toBe(clock.toISOString());
    // Paused: no +5, no second pause, and the status says so.
    expect((await call('POST', `/api/blocks/${block.id}/extend`)).status).toBe(409);
    expect((await call('POST', `/api/blocks/${block.id}/pause`)).status).toBe(409);
    const { body: status } = await call<Status>('GET', '/api/status');
    expect(status.activeBlock?.paused).toBe(true);

    advance(60);
    const { body: resumed } = await call<Block>('POST', `/api/blocks/${block.id}/resume`);
    expect(resumed.pausedAt).toBeNull();
    expect(new Date(resumed.endsAt).getTime() - clock.getTime()).toBe(15 * 60_000);
    expect((await call('POST', `/api/blocks/${block.id}/resume`)).status).toBe(409);

    advance(5);
    const { body: after } = await call<Status>('GET', '/api/status');
    expect(after.focusMinutes).toBe(15);
  });

  it('done while paused completes the step without a break', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A', 'B']);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    advance(10);
    await call('POST', `/api/blocks/${block.id}/pause`);
    advance(120);
    const { body: result } = await call<FinishResult>('POST', `/api/blocks/${block.id}/finish`, {
      outcome: 'done',
    });
    expect(result.break).toBeNull();
    const { body: status } = await call<Status>('GET', '/api/status');
    expect(status.focusMinutes).toBe(10);
  });

  it('a break can be started after an early Done', async () => {
    await call('POST', '/api/workday/start');
    expect((await call('POST', '/api/breaks')).status).toBe(409);
    await setUpCurrentTask(['A', 'B']);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    expect((await call('POST', '/api/breaks')).status).toBe(409);
    advance(10);
    await call('POST', `/api/blocks/${block.id}/finish`, { outcome: 'done' });
    const { body: brk } = await call<Break>('POST', '/api/breaks');
    expect(brk.kind).toBe('short');
    expect(brk.plannedSeconds).toBe(5 * 60);
    expect((await call('POST', '/api/breaks')).status).toBe(409);
  });

  it('moving the end time resizes a running break', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A', 'B']);
    const result = await runBlock('done');
    const id = result.break!.id;
    const at = (minutes: number) => new Date(clock.getTime() + minutes * 60_000).toISOString();
    const { body: moved } = await call<Break>('PATCH', `/api/breaks/${id}`, { endsAt: at(12) });
    expect(moved.plannedSeconds).toBe(12 * 60);
    expect((await call('PATCH', `/api/breaks/${id}`, { endsAt: at(-1) })).status).toBe(400);
    advance(13);
    expect((await call('PATCH', `/api/breaks/${id}`, { endsAt: at(5) })).status).toBe(409);
  });

  it('skipping a break or starting a block ends it', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A', 'B', 'C']);
    const first = await runBlock('done');
    expect((await call('POST', `/api/breaks/${first.break!.id}/end`)).status).toBe(204);
    expect((await call<AppState>('GET', '/api/state')).body.break).toBeNull();

    await runBlock('done');
    await call('POST', '/api/blocks');
    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.break).toBeNull();
    expect(state.block).not.toBeNull();
  });

  it('settings change the next block and break lengths', async () => {
    const { body: before } = await call<Settings>('GET', '/api/settings');
    expect(before).toEqual({
      focusMinutes: 25,
      breakMinutes: 5,
      longBreakMinutes: 15,
      longBreakEvery: 4,
      headsUp: true,
      showClock: true,
      showEndTime: true,
      earlyBreak: true,
      focusRoom: true,
      focusRoomUrl: '',
      calmFocus: true,
      focusMusic: true,
      editEndTime: true,
      endDayOffer: true,
      endDayAfter: '15:00',
      breakNext: true,
      skipDefers: true,
      focusMusicUrl: 'https://app.endel.io/player/focus',
    });
    await call('PATCH', '/api/settings', { focusMinutes: 50, breakMinutes: 10 });
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A']);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    expect(block.plannedSeconds).toBe(50 * 60);
    advance(50);
    const { body } = await call<FinishResult>('POST', `/api/blocks/${block.id}/finish`, {
      outcome: 'stuck',
    });
    expect(body.break?.plannedSeconds).toBe(10 * 60);

    const bad = await call('PATCH', '/api/settings', { focusMinutes: 0 });
    expect(bad.status).toBe(400);
  });

  it('ending the workday closes a running break', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A']);
    await runBlock('done');
    advance(2);
    await call('POST', '/api/workday/end');
    const { body } = await call<{ breaks: { ended_at: string }[] }>('GET', '/api/export');
    expect(body.breaks[0]!.ended_at).toBe(clock.toISOString());
  });
});

describe("today's plan and starting", () => {
  async function task(title: string): Promise<Task> {
    return (await call<Task>('POST', '/api/tasks', { title })).body;
  }

  it('offers the next planned task once the current one is done', async () => {
    await call('POST', '/api/workday/start');
    const [a, b] = [await task('A'), await task('B')];
    await task('C');
    const { body: plan } = await call<Task[]>('PUT', '/api/plan', { taskIds: [b.id, a.id] });
    expect(plan.map((t) => t.title)).toEqual(['B', 'A']);
    expect(plan[0]!.plannedFor).toBe('2026-09-25');

    let { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.nextTask).toEqual({ id: b.id, title: 'B' });

    await call('POST', `/api/tasks/${b.id}/current`);
    ({ body: state } = await call<AppState>('GET', '/api/state'));
    expect(state.nextTask?.title).toBe('A');

    await call('PATCH', `/api/tasks/${b.id}`, { status: 'done' });
    await call('POST', `/api/tasks/${a.id}/current`);
    ({ body: state } = await call<AppState>('GET', '/api/state'));
    expect(state.nextTask).toBeNull();
    expect((await call<Task[]>('GET', '/api/plan')).body.map((t) => t.id)).toEqual([a.id]);
  });

  it('a planned task started as is closes on Done, and the break already knows the next one', async () => {
    await call('POST', '/api/workday/start');
    const [a, b] = [await task('A'), await task('B')];
    await call('PUT', '/api/plan', { taskIds: [a.id, b.id] });
    await call('POST', `/api/tasks/${a.id}/current`);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    advance(25);
    const { body: result } = await call<FinishResult>('POST', `/api/blocks/${block.id}/finish`, {
      outcome: 'done',
    });
    expect(result.taskDone).toBe(true);
    expect(result.break).not.toBeNull();

    let { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.break).not.toBeNull();
    expect(state.currentTask).toBeNull();
    expect(state.nextTask).toEqual({ id: b.id, title: 'B' });

    // "Start it now" on the break: make B current and start, which ends the break.
    await call('POST', `/api/tasks/${b.id}/current`);
    await call('POST', '/api/blocks');
    ({ body: state } = await call<AppState>('GET', '/api/state'));
    expect(state.break).toBeNull();
    expect(state.block?.stepText).toBe('B');
  });

  it('keeps the plan to three open tasks', async () => {
    const ids = [];
    for (const t of ['A', 'B', 'C', 'D']) ids.push((await task(t)).id);
    expect((await call('PUT', '/api/plan', { taskIds: ids })).status).toBe(400);
    expect((await call('PUT', '/api/plan', { taskIds: [ids[0], ids[0]] })).status).toBe(400);
    await call('PATCH', `/api/tasks/${ids[3]}`, { status: 'done' });
    expect((await call('PUT', '/api/plan', { taskIds: [ids[3]] })).status).toBe(409);
  });

  it("lets yesterday's plan go quietly", async () => {
    const a = await task('A');
    await call('PUT', '/api/plan', { taskIds: [a.id] });
    advance(24 * 60);
    expect((await call<Task[]>('GET', '/api/plan')).body).toEqual([]);
    expect((await call<AppState>('GET', '/api/state')).body.nextTask).toBeNull();
  });

  it("starts a new day fresh: yesterday's current task goes back to the inbox", async () => {
    await call('POST', '/api/workday/start');
    const a = await task('A');
    await call('POST', `/api/tasks/${a.id}/current`);
    await call('POST', '/api/workday/end');

    // Starting again the same day keeps it.
    await call('POST', '/api/workday/start');
    expect((await call<AppState>('GET', '/api/state')).body.currentTask?.id).toBe(a.id);

    advance(24 * 60);
    const b = await task('B');
    await call('PUT', '/api/plan', { taskIds: [b.id] });
    await call('POST', '/api/workday/start');
    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.currentTask).toBeNull();
    expect(state.nextTask).toEqual({ id: b.id, title: 'B' });
    expect((await call<Task>('GET', `/api/tasks/${a.id}`)).body.status).toBe('inbox');
  });

  it("keeps a current task that is on today's plan when the day starts", async () => {
    const a = await task('A');
    await call('POST', `/api/tasks/${a.id}/current`);
    await call('PUT', '/api/plan', { taskIds: [a.id] });
    await call('POST', '/api/workday/start');
    expect((await call<AppState>('GET', '/api/state')).body.currentTask?.id).toBe(a.id);
  });

  it('starts a block of the length picked, and Keep going repeats it', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['A']);
    const { body: block } = await call<Block>('POST', '/api/blocks', { minutes: 10 });
    expect(block.plannedSeconds).toBe(600);
    await call('POST', `/api/blocks/${block.id}/extend`);
    advance(15);
    const { body } = await call<FinishResult>('POST', `/api/blocks/${block.id}/finish`, {
      outcome: 'keep_going',
    });
    expect(body.next?.plannedSeconds).toBe(600);
    expect((await call('POST', '/api/blocks', { minutes: 0 })).status).toBe(400);
  });

  it('tells the screens the default length and which features are on', async () => {
    await call('PATCH', '/api/settings', { headsUp: false, focusMinutes: 20, showClock: false });
    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.timers).toEqual({
      focusMinutes: 20,
      headsUp: false,
      showClock: false,
      showEndTime: true,
      earlyBreak: true,
      focusRoom: true,
      focusRoomUrl: '',
      calmFocus: true,
      focusMusic: true,
      editEndTime: true,
      endDayOffer: true,
      breakNext: true,
      skipDefers: true,
      focusMusicUrl: 'https://app.endel.io/player/focus',
    });
  });

  it('keeps an https focus room link and refuses anything else', async () => {
    const url = 'https://discord.com/channels/1/2';
    await call('PATCH', '/api/settings', { focusRoomUrl: url });
    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.timers.focusRoomUrl).toBe(url);
    for (const bad of ['javascript:alert(1)', 'http://example.com', 'not a link']) {
      expect((await call('PATCH', '/api/settings', { focusRoomUrl: bad })).status).toBe(400);
    }
    await call('PATCH', '/api/settings', { focusRoomUrl: '' });
    const { body: cleared } = await call<Settings>('GET', '/api/settings');
    expect(cleared.focusRoomUrl).toBe('');
  });

  it('offers to end the day only from the chosen time, while a workday is open', async () => {
    // The test clock starts at a fixed time; pick "from" times either side of it.
    const nowHHMM = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Pacific/Auckland',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(clock);
    expect((await call<AppState>('GET', '/api/state')).body.endDayOffer).toBe(false);
    await call('POST', '/api/workday/start');
    await call('PATCH', '/api/settings', { endDayAfter: nowHHMM });
    expect((await call<AppState>('GET', '/api/state')).body.endDayOffer).toBe(true);
    await call('PATCH', '/api/settings', { endDayOffer: false });
    expect((await call<AppState>('GET', '/api/state')).body.endDayOffer).toBe(false);
    expect((await call('PATCH', '/api/settings', { endDayAfter: '25:00' })).status).toBe(400);
  });

  it('keeps an https focus music link and refuses anything else', async () => {
    const url = 'https://my.brain.fm/focus';
    await call('PATCH', '/api/settings', { focusMusicUrl: url });
    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.timers.focusMusicUrl).toBe(url);
    for (const bad of ['javascript:alert(1)', 'http://example.com', 'intent://x']) {
      expect((await call('PATCH', '/api/settings', { focusMusicUrl: bad })).status).toBe(400);
    }
  });
});

describe('ending the day', () => {
  it('manual end switches to off-mode and lists what got done', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['Open the doc', 'Write the heading']);
    const { body: block } = await call<Block>('POST', '/api/blocks');
    advance(10);
    await call('POST', `/api/blocks/${block.id}/finish`, { outcome: 'done' });

    const { body: today } = await call<Today>('POST', '/api/workday/end');
    expect(today.done.map((d) => d.text)).toEqual(['Open the doc']);

    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.mode).toBe('off');
    expect(state.offReason).toBe('ended');

    const { body: status } = await call<Status>('GET', '/api/status');
    expect(status).toMatchObject({
      workdayStarted: true,
      workdayEnded: true,
      stepsCompleted: 1,
      focusMinutes: 10,
      activeBlock: null,
    });
  });

  it('auto-closes a forgotten workday at the cutoff, quietly', async () => {
    await call('POST', '/api/workday/start');
    await setUpCurrentTask(['Open the doc']);
    await call('POST', '/api/blocks'); // left running
    clock = new Date('2026-09-25T17:00:00.000Z'); // 05:00 NZST next morning

    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.mode).toBe('off');
    expect(state.offReason).toBe('not_started');
    expect(state.block).toBeNull();

    const blocks = db.prepare('SELECT outcome, ended_at FROM focus_blocks').all();
    expect(blocks).toEqual([{ outcome: 'abandoned', ended_at: '2026-09-24T21:25:00.000Z' }]);
    const wd = db.prepare('SELECT ended_at, end_reason FROM workdays').get();
    expect(wd).toEqual({ ended_at: '2026-09-25T16:00:00.000Z', end_reason: 'auto' });
  });

  it('keeps a late-night workday open until the cutoff', async () => {
    clock = new Date('2026-09-25T11:00:00.000Z'); // 23:00 NZST
    await call('POST', '/api/workday/start');
    clock = new Date('2026-09-25T15:30:00.000Z'); // 03:30 — still the same logical day
    const { body: state } = await call<AppState>('GET', '/api/state');
    expect(state.mode).toBe('on');
  });
});

describe('api hygiene', () => {
  it('validates input', async () => {
    const res = await call<{ error: { code: string } }>('POST', '/api/tasks', { title: '  ' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_request');
  });

  it('returns JSON 404s under /api', async () => {
    const res = await call<{ error: { code: string } }>('GET', '/api/tasks/999');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('exports everything', async () => {
    await setUpCurrentTask(['A']);
    const { body } = await call<Record<string, unknown[]>>('GET', '/api/export');
    expect(body.tasks).toHaveLength(1);
    expect(body.steps).toHaveLength(1);
  });
});
