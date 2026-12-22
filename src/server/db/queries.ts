// All SQL lives here. Functions take the db and `now`, and return API-shaped objects.
import type {
  Block,
  BlockOutcome,
  Break,
  DoneItem,
  FinishResult,
  Settings,
  Status,
  Step,
  Task,
  TaskStatus,
  Workday,
} from '../../shared/api.ts';
import { logicalDate, mostRecentCutoff } from '../../shared/time.ts';
import {
  autoCloseAt,
  blockEndsAt,
  breakKind,
  earnsBreak,
  EXTEND_SECONDS,
  focusSeconds,
  isCountingDown,
  plannedSecondsEndingAt,
  resumeSeconds,
  type DayConfig,
} from '../domain/day.ts';
import { AppError, conflict, notFound } from '../errors.ts';
import type { Db } from './db.ts';

// ---- Row mapping ----

interface TaskRow {
  id: number;
  title: string;
  notes: string;
  status: TaskStatus;
  created_at: string;
  completed_at: string | null;
  planned_for: string | null;
}

interface StepRow {
  id: number;
  task_id: number;
  text: string;
  position: number;
  status: Step['status'];
  parent_step_id: number | null;
  source: Step['source'];
  created_at: string;
  done_at: string | null;
}

interface WorkdayRow {
  id: number;
  local_date: string;
  started_at: string;
  ended_at: string | null;
  end_reason: Workday['endReason'];
}

interface BlockRow {
  id: number;
  step_id: number | null;
  workday_id: number;
  started_at: string;
  planned_seconds: number;
  base_seconds: number | null;
  ended_at: string | null;
  outcome: BlockOutcome | null;
  paused_at: string | null;
  paused_seconds: number;
  step_text: string | null;
}

interface BreakRow {
  id: number;
  workday_id: number;
  after_block_id: number | null;
  kind: Break['kind'];
  started_at: string;
  planned_seconds: number;
  ended_at: string | null;
}

interface SettingsRow {
  focus_minutes: number;
  break_minutes: number;
  long_break_minutes: number;
  long_break_every: number;
  heads_up: number;
  show_clock: number;
  show_end_time: number;
  early_break: number;
  focus_room: number;
  focus_room_url: string;
  calm_focus: number;
  focus_music: number;
  focus_music_url: string;
  edit_end_time: number;
  end_day_offer: number;
  break_next: number;
  skip_defers: number;
  end_day_after: string;
}

const toTask = (r: TaskRow): Task => ({
  id: r.id,
  title: r.title,
  notes: r.notes,
  status: r.status,
  createdAt: r.created_at,
  completedAt: r.completed_at,
  plannedFor: r.planned_for,
});

const toStep = (r: StepRow): Step => ({
  id: r.id,
  taskId: r.task_id,
  text: r.text,
  position: r.position,
  status: r.status,
  parentStepId: r.parent_step_id,
  source: r.source,
  createdAt: r.created_at,
  doneAt: r.done_at,
});

const toWorkday = (r: WorkdayRow): Workday => ({
  id: r.id,
  localDate: r.local_date,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  endReason: r.end_reason,
});

const toBlock = (r: BlockRow): Block => ({
  id: r.id,
  stepId: r.step_id,
  stepText: r.step_text,
  startedAt: r.started_at,
  endsAt: blockEndsAt({ startedAt: r.started_at, plannedSeconds: r.planned_seconds }).toISOString(),
  plannedSeconds: r.planned_seconds,
  pausedAt: r.paused_at,
});

const toBreak = (r: BreakRow): Break => ({
  id: r.id,
  kind: r.kind,
  startedAt: r.started_at,
  endsAt: blockEndsAt({ startedAt: r.started_at, plannedSeconds: r.planned_seconds }).toISOString(),
  plannedSeconds: r.planned_seconds,
});

const iso = (d: Date) => d.toISOString();

const timer = (row: {
  started_at: string;
  planned_seconds: number;
  ended_at: string | null;
  paused_at?: string | null;
}) => ({
  startedAt: row.started_at,
  plannedSeconds: row.planned_seconds,
  endedAt: row.ended_at,
  pausedAt: row.paused_at ?? null,
});

/** Ends a block or break at `at`, or at its planned end if that came first. */
const cappedEnd = (row: { started_at: string; planned_seconds: number }, at: Date): Date => {
  const plannedEnd = blockEndsAt({
    startedAt: row.started_at,
    plannedSeconds: row.planned_seconds,
  });
  return plannedEnd < at ? plannedEnd : at;
};

// ---- Settings ----

export function getSettings(db: Db, defaults: Settings): Settings {
  const row = db.prepare('SELECT * FROM settings WHERE id = 1').get() as SettingsRow | undefined;
  if (!row) return defaults;
  return {
    focusMinutes: row.focus_minutes,
    breakMinutes: row.break_minutes,
    longBreakMinutes: row.long_break_minutes,
    longBreakEvery: row.long_break_every,
    headsUp: row.heads_up === 1,
    showClock: row.show_clock === 1,
    showEndTime: row.show_end_time === 1,
    earlyBreak: row.early_break === 1,
    focusRoom: row.focus_room === 1,
    focusRoomUrl: row.focus_room_url,
    calmFocus: row.calm_focus === 1,
    focusMusic: row.focus_music === 1,
    focusMusicUrl: row.focus_music_url,
    editEndTime: row.edit_end_time === 1,
    endDayOffer: row.end_day_offer === 1,
    endDayAfter: row.end_day_after,
    breakNext: row.break_next === 1,
    skipDefers: row.skip_defers === 1,
  };
}

export function updateSettings(db: Db, defaults: Settings, patch: Partial<Settings>): Settings {
  const next = { ...getSettings(db, defaults), ...patch };
  db.prepare(
    `INSERT OR REPLACE INTO settings
       (id, focus_minutes, break_minutes, long_break_minutes, long_break_every, heads_up,
        show_clock, show_end_time, early_break, focus_room, focus_room_url,
        calm_focus, focus_music, focus_music_url, edit_end_time,
        end_day_offer, end_day_after, break_next, skip_defers)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    next.focusMinutes,
    next.breakMinutes,
    next.longBreakMinutes,
    next.longBreakEvery,
    next.headsUp ? 1 : 0,
    next.showClock ? 1 : 0,
    next.showEndTime ? 1 : 0,
    next.earlyBreak ? 1 : 0,
    next.focusRoom ? 1 : 0,
    next.focusRoomUrl,
    next.calmFocus ? 1 : 0,
    next.focusMusic ? 1 : 0,
    next.focusMusicUrl,
    next.editEndTime ? 1 : 0,
    next.endDayOffer ? 1 : 0,
    next.endDayAfter,
    next.breakNext ? 1 : 0,
    next.skipDefers ? 1 : 0,
  );
  return next;
}

// ---- Tasks ----

export function listTasks(db: Db, statuses: TaskStatus[]): Task[] {
  const placeholders = statuses.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT * FROM tasks WHERE status IN (${placeholders})
       ORDER BY status = 'current' DESC, created_at DESC, id DESC`,
    )
    .all(...statuses) as TaskRow[];
  return rows.map(toTask);
}

function taskRow(db: Db, id: number): TaskRow {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  if (!row) throw notFound('Task');
  return row;
}

export function getTask(db: Db, id: number): Task {
  return toTask(taskRow(db, id));
}

export function createTask(db: Db, title: string, now: Date): Task {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO tasks (title, created_at) VALUES (?, ?)')
    .run(title, iso(now));
  return getTask(db, Number(lastInsertRowid));
}

export function updateTask(
  db: Db,
  id: number,
  patch: { title?: string; notes?: string; status?: 'inbox' | 'done' | 'dropped' },
  now: Date,
): Task {
  const current = taskRow(db, id);
  const status = patch.status ?? current.status;
  const completedAt =
    patch.status === undefined ? current.completed_at : patch.status === 'inbox' ? null : iso(now);
  db.prepare(
    'UPDATE tasks SET title = ?, notes = ?, status = ?, completed_at = ? WHERE id = ?',
  ).run(patch.title ?? current.title, patch.notes ?? current.notes, status, completedAt, id);
  return getTask(db, id);
}

export function deleteTask(db: Db, id: number): void {
  taskRow(db, id);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
}

export function makeCurrent(db: Db, id: number): Task {
  return db.transaction(() => {
    taskRow(db, id);
    if (openBlockRow(db)) {
      throw conflict('block_running', 'Finish the running block before switching tasks');
    }
    db.prepare("UPDATE tasks SET status = 'inbox' WHERE status = 'current'").run();
    db.prepare("UPDATE tasks SET status = 'current', completed_at = NULL WHERE id = ?").run(id);
    return getTask(db, id);
  })();
}

// ---- Today's plan ----

/** Today's shortlist, in order. Tasks that were finished or dropped fall off it. */
export function getPlan(db: Db, today: string): Task[] {
  const rows = db
    .prepare(
      `SELECT * FROM tasks WHERE planned_for = ? AND status IN ('inbox', 'current')
       ORDER BY plan_position, id`,
    )
    .all(today) as TaskRow[];
  return rows.map(toTask);
}

/** Replaces today's shortlist. Only open tasks can be planned. */
export function setPlan(db: Db, taskIds: number[], today: string): Task[] {
  return db.transaction(() => {
    for (const id of taskIds) {
      const row = taskRow(db, id);
      if (row.status !== 'inbox' && row.status !== 'current') {
        throw conflict('task_closed', "Only open tasks can go on today's plan");
      }
    }
    db.prepare(
      'UPDATE tasks SET planned_for = NULL, plan_position = NULL WHERE planned_for = ?',
    ).run(today);
    const plan = db.prepare('UPDATE tasks SET planned_for = ?, plan_position = ? WHERE id = ?');
    taskIds.forEach((id, i) => plan.run(today, i, id));
    return getPlan(db, today);
  })();
}

/** The first planned task that isn't current yet. */
export function nextTask(db: Db, today: string): { id: number; title: string } | null {
  const row = db
    .prepare(
      `SELECT id, title FROM tasks WHERE planned_for = ? AND status = 'inbox'
       ORDER BY plan_position, id LIMIT 1`,
    )
    .get(today) as { id: number; title: string } | undefined;
  return row ?? null;
}

// ---- Steps ----

export function listSteps(db: Db, taskId: number): Step[] {
  taskRow(db, taskId);
  const rows = db
    .prepare('SELECT * FROM steps WHERE task_id = ? ORDER BY position, id')
    .all(taskId) as StepRow[];
  return rows.map(toStep);
}

function stepRow(db: Db, id: number): StepRow {
  const row = db.prepare('SELECT * FROM steps WHERE id = ?').get(id) as StepRow | undefined;
  if (!row) throw notFound('Step');
  return row;
}

/** Appends steps, or inserts them before `beforeStepId` (a smaller first move when stuck). */
export function addSteps(
  db: Db,
  taskId: number,
  texts: string[],
  now: Date,
  beforeStepId?: number,
): Step[] {
  return db.transaction(() => {
    taskRow(db, taskId);
    let position: number;
    let parent: number | null = null;
    if (beforeStepId !== undefined) {
      const before = stepRow(db, beforeStepId);
      if (before.task_id !== taskId) throw notFound('Step');
      position = before.position;
      parent = before.id;
      db.prepare(
        'UPDATE steps SET position = position + ? WHERE task_id = ? AND position >= ?',
      ).run(texts.length, taskId, position);
    } else {
      const max = db
        .prepare('SELECT MAX(position) FROM steps WHERE task_id = ?')
        .pluck()
        .get(taskId) as number | null;
      position = max === null ? 0 : max + 1;
    }
    const insert = db.prepare(
      `INSERT INTO steps (task_id, text, position, parent_step_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const ids = texts.map((text, i) =>
      Number(insert.run(taskId, text, position + i, parent, iso(now)).lastInsertRowid),
    );
    return ids.map((id) => toStep(stepRow(db, id)));
  })();
}

export function updateStep(
  db: Db,
  id: number,
  patch: { text?: string; status?: Step['status']; position?: number },
  now: Date,
): Step {
  return db.transaction(() => {
    const row = stepRow(db, id);
    if (patch.text !== undefined) {
      db.prepare('UPDATE steps SET text = ? WHERE id = ?').run(patch.text, id);
    }
    if (patch.status !== undefined && patch.status !== row.status) {
      db.prepare('UPDATE steps SET status = ?, done_at = ? WHERE id = ?').run(
        patch.status,
        patch.status === 'done' ? iso(now) : null,
        id,
      );
    }
    if (patch.position !== undefined) {
      const order = db
        .prepare('SELECT id FROM steps WHERE task_id = ? AND id != ? ORDER BY position, id')
        .pluck()
        .all(row.task_id, id) as number[];
      order.splice(Math.min(patch.position, order.length), 0, id);
      const setPos = db.prepare('UPDATE steps SET position = ? WHERE id = ?');
      order.forEach((stepId, i) => setPos.run(i, stepId));
    }
    return toStep(stepRow(db, id));
  })();
}

export function deleteStep(db: Db, id: number): void {
  stepRow(db, id);
  db.prepare('DELETE FROM steps WHERE id = ?').run(id);
}

export function currentTaskAndStep(db: Db): {
  task: { id: number; title: string; hasSteps: boolean } | null;
  step: { id: number; text: string } | null;
} {
  const row = db
    .prepare(
      `SELECT id, title, EXISTS (SELECT 1 FROM steps WHERE task_id = tasks.id) AS has_steps
       FROM tasks WHERE status = 'current'`,
    )
    .get() as { id: number; title: string; has_steps: number } | undefined;
  if (!row) return { task: null, step: null };
  const task = { id: row.id, title: row.title, hasSteps: row.has_steps === 1 };
  const step = db
    .prepare(
      `SELECT id, text FROM steps WHERE task_id = ? AND status = 'todo'
       ORDER BY position, id LIMIT 1`,
    )
    .get(task.id) as { id: number; text: string } | undefined;
  return { task, step: step ?? null };
}

// ---- Workdays ----

function openWorkdayRow(db: Db): WorkdayRow | undefined {
  return db
    .prepare('SELECT * FROM workdays WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1')
    .get() as WorkdayRow | undefined;
}

export function openWorkday(db: Db): Workday | null {
  const row = openWorkdayRow(db);
  return row ? toWorkday(row) : null;
}

export function latestWorkdayFor(db: Db, localDate: string): Workday | null {
  const row = db
    .prepare('SELECT * FROM workdays WHERE local_date = ? ORDER BY id DESC LIMIT 1')
    .get(localDate) as WorkdayRow | undefined;
  return row ? toWorkday(row) : null;
}

/**
 * Opens today's workday. Idempotent: returns the open one if there is one.
 * The first start of a day starts fresh: a task left current from an earlier day goes
 * back to the inbox quietly, unless it's already on today's plan.
 */
export function startWorkday(db: Db, now: Date, day: DayConfig): Workday {
  return db.transaction(() => {
    const open = openWorkdayRow(db);
    if (open) return toWorkday(open);
    const localDate = logicalDate(now, day.tz, day.cutoff);
    if (!latestWorkdayFor(db, localDate)) {
      db.prepare(
        `UPDATE tasks SET status = 'inbox'
         WHERE status = 'current' AND (planned_for IS NULL OR planned_for <> ?)`,
      ).run(localDate);
    }
    const { lastInsertRowid } = db
      .prepare('INSERT INTO workdays (local_date, started_at) VALUES (?, ?)')
      .run(localDate, iso(now));
    return toWorkday(
      db.prepare('SELECT * FROM workdays WHERE id = ?').get(lastInsertRowid) as WorkdayRow,
    );
  })();
}

/** Closes the open workday at `at`, abandoning any running block or break. No-op if none is open. */
export function endWorkday(db: Db, at: Date, reason: 'manual' | 'auto'): void {
  db.transaction(() => {
    const open = openWorkdayRow(db);
    if (!open) return;
    const block = openBlockRow(db);
    if (block) {
      db.prepare("UPDATE focus_blocks SET ended_at = ?, outcome = 'abandoned' WHERE id = ?").run(
        iso(cappedEnd(block, at)),
        block.id,
      );
    }
    const brk = openBreakRow(db);
    if (brk) {
      db.prepare('UPDATE breaks SET ended_at = ? WHERE id = ?').run(
        iso(cappedEnd(brk, at)),
        brk.id,
      );
    }
    db.prepare('UPDATE workdays SET ended_at = ?, end_reason = ? WHERE id = ?').run(
      iso(at),
      reason,
      open.id,
    );
  })();
}

/** Quietly closes a workday left open past the cutoff. Called before every API request. */
export function autoClose(db: Db, now: Date, day: DayConfig): void {
  const open = openWorkday(db);
  if (!open) return;
  const at = autoCloseAt(open, now, day);
  if (at) endWorkday(db, at, 'auto');
}

// ---- Focus blocks ----

const BLOCK_SELECT = `SELECT fb.*, s.text AS step_text
  FROM focus_blocks fb LEFT JOIN steps s ON s.id = fb.step_id`;

function openBlockRow(db: Db): BlockRow | undefined {
  return db
    .prepare(`${BLOCK_SELECT} WHERE fb.ended_at IS NULL ORDER BY fb.id DESC LIMIT 1`)
    .get() as BlockRow | undefined;
}

export function openBlock(db: Db): Block | null {
  const row = openBlockRow(db);
  return row ? toBlock(row) : null;
}

function insertBlock(
  db: Db,
  stepId: number,
  workdayId: number,
  now: Date,
  plannedSeconds: number,
): Block {
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO focus_blocks (step_id, workday_id, started_at, planned_seconds, base_seconds)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(stepId, workdayId, iso(now), plannedSeconds, plannedSeconds);
  return toBlock(db.prepare(`${BLOCK_SELECT} WHERE fb.id = ?`).get(lastInsertRowid) as BlockRow);
}

/**
 * Starts a block on the current step. A task that was never broken down is worked on
 * as is: its title becomes its one step.
 */
export function startBlock(db: Db, now: Date, plannedSeconds: number): Block {
  return db.transaction(() => {
    const workday = openWorkdayRow(db);
    if (!workday) throw conflict('workday_not_started', 'Start the workday first');
    if (openBlockRow(db)) throw conflict('block_running', 'A block is already running');
    const current = currentTaskAndStep(db);
    const step =
      current.step ??
      (current.task && !current.task.hasSteps
        ? addSteps(db, current.task.id, [current.task.title], now)[0]!
        : null);
    if (!step) throw conflict('no_current_step', 'There is no current step to work on');
    // Starting to work ends the break.
    db.prepare('UPDATE breaks SET ended_at = ? WHERE ended_at IS NULL').run(iso(now));
    return insertBlock(db, step.id, workday.id, now, plannedSeconds);
  })();
}

/**
 * Finishes the running block. 'done' completes its step; 'keep_going' starts a fresh
 * block on the same step and returns it. Done or Stuck at time's up starts a break, and so
 * does an early Done with `takeBreak`.
 */
export function finishBlock(
  db: Db,
  id: number,
  outcome: BlockOutcome,
  now: Date,
  settings: Settings,
  takeBreak = false,
  deferStep = false,
): FinishResult {
  return db.transaction(() => {
    const block = openBlockRow(db);
    if (!block || block.id !== id) {
      throw conflict('block_not_open', 'That block is not running');
    }
    db.prepare('UPDATE focus_blocks SET ended_at = ?, outcome = ? WHERE id = ?').run(
      iso(now),
      outcome,
      id,
    );
    let taskDone = false;
    if (outcome === 'done' && block.step_id !== null) {
      db.prepare(
        "UPDATE steps SET status = 'done', done_at = ? WHERE id = ? AND status = 'todo'",
      ).run(iso(now), block.step_id);
      taskDone = finishTaskStartedAsIs(db, block.step_id, now);
    }
    if (outcome === 'stuck' && deferStep && block.step_id !== null) {
      sendStepToBack(db, block.step_id, now);
    }
    if (outcome === 'keep_going' && block.step_id !== null) {
      // Same length as the block you chose, without its +5 mins.
      const seconds = block.base_seconds ?? settings.focusMinutes * 60;
      const next = insertBlock(db, block.step_id, block.workday_id, now, seconds);
      return { next, break: null, taskDone: false };
    }
    if (earnsBreak(outcome, timer(block), now, takeBreak)) {
      return { next: null, break: startBreak(db, block, now, settings), taskDone };
    }
    return { next: null, break: null, taskDone };
  })();
}

/**
 * A task started as is (its only step is its own title) is finished when that step is:
 * there's nothing left to decide, so it goes straight to done and "Next up" can follow.
 * Tasks with real steps stay current, so you can still add one. Returns whether it closed.
 */
function finishTaskStartedAsIs(db: Db, stepId: number, now: Date): boolean {
  const task = db
    .prepare(
      `SELECT t.id, t.title, t.status FROM tasks t JOIN steps s ON s.task_id = t.id
       WHERE s.id = ?`,
    )
    .get(stepId) as { id: number; title: string; status: TaskStatus } | undefined;
  if (!task || task.status !== 'current') return false;
  const steps = db
    .prepare("SELECT text, status FROM steps WHERE task_id = ? AND status != 'replaced'")
    .all(task.id) as { text: string; status: string }[];
  const asIs = steps.length === 1 && steps[0]!.text === task.title && steps[0]!.status === 'done';
  if (!asIs) return false;
  db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(
    iso(now),
    task.id,
  );
  return true;
}

/**
 * Stuck and skipped: put the step behind the task's other open steps, so the next block is on
 * something else and this one comes back later. A task's only open step stays where it is.
 */
function sendStepToBack(db: Db, stepId: number, now: Date): void {
  const step = stepRow(db, stepId);
  if (step.status !== 'todo') return;
  const others = db
    .prepare("SELECT COUNT(*) FROM steps WHERE task_id = ? AND status = 'todo' AND id != ?")
    .pluck()
    .get(step.task_id, stepId) as number;
  if (others === 0) return;
  // A position past the end puts it last (updateStep renumbers the task's steps).
  updateStep(db, stepId, { position: Number.MAX_SAFE_INTEGER }, now);
}

/** "+5 min" on a running block. */
export function extendBlock(db: Db, id: number, now: Date): Block {
  const block = openBlockRow(db);
  if (!block || block.id !== id || !isCountingDown(timer(block), now)) {
    throw conflict('block_not_running', 'That block is not counting down');
  }
  db.prepare('UPDATE focus_blocks SET planned_seconds = planned_seconds + ? WHERE id = ?').run(
    EXTEND_SECONDS,
    id,
  );
  return toBlock(db.prepare(`${BLOCK_SELECT} WHERE fb.id = ?`).get(id) as BlockRow);
}

/** Moves the running block's end to `endsAt`, so the countdown follows. */
export function setBlockEnd(db: Db, id: number, endsAt: Date, now: Date): Block {
  const block = openBlockRow(db);
  if (!block || block.id !== id || !isCountingDown(timer(block), now)) {
    throw conflict('block_not_running', 'That block is not counting down');
  }
  const planned = plannedSecondsEndingAt(block.started_at, endsAt, now);
  if (planned === null) {
    throw new AppError(400, 'bad_end_time', 'Pick a time at least a minute away, within 4 hours');
  }
  db.prepare('UPDATE focus_blocks SET planned_seconds = ? WHERE id = ?').run(planned, id);
  return toBlock(db.prepare(`${BLOCK_SELECT} WHERE fb.id = ?`).get(id) as BlockRow);
}

const blockById = (db: Db, id: number) =>
  toBlock(db.prepare(`${BLOCK_SELECT} WHERE fb.id = ?`).get(id) as BlockRow);

/** Pauses the running block: the countdown stops until it's resumed. */
export function pauseBlock(db: Db, id: number, now: Date): Block {
  const block = openBlockRow(db);
  if (!block || block.id !== id || !isCountingDown(timer(block), now)) {
    throw conflict('block_not_running', 'That block is not counting down');
  }
  db.prepare('UPDATE focus_blocks SET paused_at = ? WHERE id = ?').run(iso(now), id);
  return blockById(db, id);
}

/** Resumes a paused block with the time it had left. */
export function resumeBlock(db: Db, id: number, now: Date): Block {
  const block = openBlockRow(db);
  if (!block || block.id !== id || !block.paused_at) {
    throw conflict('block_not_paused', 'That block is not paused');
  }
  const { plannedSeconds, pausedFor } = resumeSeconds(
    { plannedSeconds: block.planned_seconds, pausedAt: block.paused_at },
    now,
  );
  db.prepare(
    `UPDATE focus_blocks
     SET paused_at = NULL, planned_seconds = ?, paused_seconds = paused_seconds + ?
     WHERE id = ?`,
  ).run(plannedSeconds, pausedFor, id);
  return blockById(db, id);
}

// ---- Breaks ----

function openBreakRow(db: Db): BreakRow | undefined {
  return db
    .prepare('SELECT * FROM breaks WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1')
    .get() as BreakRow | undefined;
}

export function openBreak(db: Db): Break | null {
  const row = openBreakRow(db);
  return row ? toBreak(row) : null;
}

function startBreak(db: Db, after: BlockRow, now: Date, settings: Settings): Break {
  const lastLong = db
    .prepare("SELECT MAX(started_at) FROM breaks WHERE workday_id = ? AND kind = 'long'")
    .pluck()
    .get(after.workday_id) as string | null;
  const blocksSince = db
    .prepare(
      `SELECT COUNT(*) FROM focus_blocks
       WHERE workday_id = ? AND outcome IN ('done', 'stuck', 'keep_going') AND started_at > ?`,
    )
    .pluck()
    .get(after.workday_id, lastLong ?? '') as number;
  const kind = breakKind(blocksSince, settings.longBreakEvery);
  const minutes = kind === 'long' ? settings.longBreakMinutes : settings.breakMinutes;
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO breaks (workday_id, after_block_id, kind, started_at, planned_seconds)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(after.workday_id, after.id, kind, iso(now), minutes * 60);
  return toBreak(db.prepare('SELECT * FROM breaks WHERE id = ?').get(lastInsertRowid) as BreakRow);
}

/**
 * Starts a break now, after the workday's latest block: the "Take a break" offered after an
 * early Done.
 */
export function startBreakNow(db: Db, now: Date, settings: Settings): Break {
  return db.transaction(() => {
    const workday = openWorkdayRow(db);
    if (!workday) throw conflict('workday_not_started', 'Start the workday first');
    if (openBlockRow(db)) throw conflict('block_running', 'Finish the running block first');
    if (openBreakRow(db)) throw conflict('break_running', 'A break is already running');
    const last = db
      .prepare(`${BLOCK_SELECT} WHERE fb.workday_id = ? ORDER BY fb.id DESC LIMIT 1`)
      .get(workday.id) as BlockRow | undefined;
    if (!last) throw conflict('no_block_yet', 'A break comes after a focus block');
    return startBreak(db, last, now, settings);
  })();
}

/** Moves the running break's end to `endsAt`, so the countdown follows. */
export function setBreakEnd(db: Db, id: number, endsAt: Date, now: Date): Break {
  const row = openBreakRow(db);
  if (!row || row.id !== id || !isCountingDown(timer(row), now)) {
    throw conflict('break_not_running', 'That break is not counting down');
  }
  const planned = plannedSecondsEndingAt(row.started_at, endsAt, now);
  if (planned === null) {
    throw new AppError(400, 'bad_end_time', 'Pick a time at least a minute away, within 4 hours');
  }
  db.prepare('UPDATE breaks SET planned_seconds = ? WHERE id = ?').run(planned, id);
  return toBreak(db.prepare('SELECT * FROM breaks WHERE id = ?').get(id) as BreakRow);
}

/** "+5 min" on a running break. */
export function extendBreak(db: Db, id: number, now: Date): Break {
  const row = openBreakRow(db);
  if (!row || row.id !== id || !isCountingDown(timer(row), now)) {
    throw conflict('break_not_running', 'That break is not counting down');
  }
  db.prepare('UPDATE breaks SET planned_seconds = planned_seconds + ? WHERE id = ?').run(
    EXTEND_SECONDS,
    id,
  );
  return toBreak(db.prepare('SELECT * FROM breaks WHERE id = ?').get(id) as BreakRow);
}

/** Ends the break now ("Skip break"). */
export function endBreak(db: Db, id: number, now: Date): void {
  const row = openBreakRow(db);
  if (!row || row.id !== id) throw conflict('break_not_open', 'That break is not running');
  db.prepare('UPDATE breaks SET ended_at = ? WHERE id = ?').run(iso(cappedEnd(row, now)), id);
}

/** Closes a break whose time has run out. Called before every API request. */
export function settleBreak(db: Db, now: Date): void {
  const row = openBreakRow(db);
  if (row && blockEndsAt(timer(row)) <= now) {
    db.prepare('UPDATE breaks SET ended_at = ? WHERE id = ?').run(iso(cappedEnd(row, now)), row.id);
  }
}

// ---- Today & status ----

export function doneSince(db: Db, since: Date): DoneItem[] {
  return db
    .prepare(
      `SELECT s.id AS stepId, s.text, t.title AS taskTitle, s.done_at AS doneAt
       FROM steps s JOIN tasks t ON t.id = s.task_id
       WHERE s.status = 'done' AND s.done_at >= ?
       ORDER BY s.done_at, s.id`,
    )
    .all(iso(since)) as DoneItem[];
}

export function status(db: Db, now: Date, day: DayConfig): Status {
  const since = mostRecentCutoff(now, day.tz, day.cutoff);
  const localDate = logicalDate(now, day.tz, day.cutoff);
  const workday = latestWorkdayFor(db, localDate);
  const blocks = db
    .prepare(`${BLOCK_SELECT} WHERE fb.started_at >= ?`)
    .all(iso(since)) as BlockRow[];
  const seconds = blocks.reduce(
    (sum, b) =>
      sum +
      focusSeconds(
        {
          startedAt: b.started_at,
          plannedSeconds: b.planned_seconds,
          endedAt: b.ended_at,
          pausedAt: b.paused_at,
          pausedSeconds: b.paused_seconds,
        },
        now,
      ),
    0,
  );
  const active = openBlock(db);
  const activeBreak = openBreak(db);
  const stepsCompleted = db
    .prepare("SELECT COUNT(*) FROM steps WHERE status = 'done' AND done_at >= ?")
    .pluck()
    .get(iso(since)) as number;
  return {
    localDate,
    workdayStarted: workday !== null,
    workdayEnded: workday !== null && workday.endedAt !== null && openWorkday(db) === null,
    stepsCompleted,
    focusMinutes: Math.floor(seconds / 60),
    activeBlock: active
      ? { startedAt: active.startedAt, endsAt: active.endsAt, paused: active.pausedAt !== null }
      : null,
    activeBreak: activeBreak
      ? { kind: activeBreak.kind, startedAt: activeBreak.startedAt, endsAt: activeBreak.endsAt }
      : null,
  };
}

// ---- Export ----

export function exportAll(db: Db, now: Date): Record<string, unknown> {
  const all = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
  return {
    app: 'anker',
    exportedAt: iso(now),
    migrations: db.prepare('SELECT name FROM schema_migrations ORDER BY name').pluck().all(),
    tasks: all('tasks'),
    steps: all('steps'),
    workdays: all('workdays'),
    focusBlocks: all('focus_blocks'),
    breaks: all('breaks'),
    settings: all('settings'),
  };
}
