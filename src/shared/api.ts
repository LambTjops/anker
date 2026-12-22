// Request schemas and response types for the JSON API. Used by the server (to validate)
// and the web client (to type its calls). See BRIEF §6.
import { z } from 'zod';

const text = z.string().trim().min(1).max(500);

export const TaskStatus = z.enum(['inbox', 'current', 'done', 'dropped']);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const BlockOutcome = z.enum(['done', 'stuck', 'keep_going', 'abandoned']);
export type BlockOutcome = z.infer<typeof BlockOutcome>;

export const IdParams = z.object({ id: z.coerce.number().int().positive() });

export const ListTasksQuery = z.object({
  status: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(',') : ['inbox', 'current']))
    .pipe(z.array(TaskStatus)),
});

export const CreateTaskBody = z.object({ title: text });

export const UpdateTaskBody = z
  .object({
    title: text.optional(),
    notes: z.string().max(5000).optional(),
    // 'current' is set through POST /api/tasks/:id/current, not here.
    status: z.enum(['inbox', 'done', 'dropped']).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Nothing to update');

export const CreateStepsBody = z.union([
  z.object({ text, beforeStepId: z.number().int().positive().optional() }),
  z.object({ texts: z.array(text).min(1).max(50) }),
]);

export const UpdateStepBody = z
  .object({
    text: text.optional(),
    status: z.enum(['todo', 'done', 'replaced']).optional(),
    position: z.number().int().min(0).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Nothing to update');

/** `takeBreak` asks for a break after an early Done (time's up earns one anyway). */
export const FinishBlockBody = z.object({
  outcome: BlockOutcome,
  takeBreak: z.boolean().optional(),
  /**
   * Stuck → "Skip for now": send the step behind the task's other open steps, so a different
   * one comes next (only when Settings → skipDefers is on and there is another open step).
   */
  deferStep: z.boolean().optional(),
});

/** The shortlist holds at most this many tasks, so a day never starts as a wall. */
export const PLAN_LIMIT = 3;

/** POST /api/blocks. `minutes` picks this block's length; the default comes from Settings. */
/** PATCH /api/blocks/:id and /api/breaks/:id: move the running timer's end. The server checks it's sensible. */
export const UpdateTimerBody = z.object({ endsAt: z.iso.datetime({ offset: true }) });

export const StartBlockBody = z
  .object({ minutes: z.number().int().min(1).max(180).optional() })
  .optional()
  .transform((b) => b ?? {});

/** PUT /api/plan: today's shortlist, in order. */
export const PlanBody = z.object({
  taskIds: z
    .array(z.number().int().positive())
    .max(PLAN_LIMIT)
    .refine((ids) => new Set(ids).size === ids.length, 'Each task only once'),
});

/** '' clears it. Only https links, so it can't carry a script. */
const HttpsLink = z.union([z.literal(''), z.url({ protocol: /^https$/ }).max(500)]);

export const UpdateSettingsBody = z
  .object({
    focusMinutes: z.number().int().min(1).max(180).optional(),
    breakMinutes: z.number().int().min(1).max(60).optional(),
    longBreakMinutes: z.number().int().min(1).max(120).optional(),
    /** A long break after this many focus blocks; 0 turns long breaks off. */
    longBreakEvery: z.number().int().min(0).max(12).optional(),
    headsUp: z.boolean().optional(),
    showClock: z.boolean().optional(),
    showEndTime: z.boolean().optional(),
    earlyBreak: z.boolean().optional(),
    focusRoom: z.boolean().optional(),
    calmFocus: z.boolean().optional(),
    focusMusic: z.boolean().optional(),
    editEndTime: z.boolean().optional(),
    endDayOffer: z.boolean().optional(),
    breakNext: z.boolean().optional(),
    skipDefers: z.boolean().optional(),
    /** Local 24-hour time, HH:MM. */
    endDayAfter: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .optional(),
    focusRoomUrl: HttpsLink.optional(),
    focusMusicUrl: HttpsLink.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Nothing to update');

// ---- Response types ----

export interface Task {
  id: number;
  title: string;
  notes: string;
  status: TaskStatus;
  createdAt: string;
  completedAt: string | null;
  /** Today's local date when the task is on today's shortlist. */
  plannedFor: string | null;
}

export interface Step {
  id: number;
  taskId: number;
  text: string;
  position: number;
  status: 'todo' | 'done' | 'replaced';
  parentStepId: number | null;
  source: 'manual' | 'coach';
  createdAt: string;
  doneAt: string | null;
}

export interface Workday {
  id: number;
  localDate: string;
  startedAt: string;
  endedAt: string | null;
  endReason: 'manual' | 'auto' | null;
}

export interface Block {
  id: number;
  stepId: number | null;
  stepText: string | null;
  startedAt: string;
  /** While a block is running this is when it ends; while paused, when it would have. */
  endsAt: string;
  plannedSeconds: number;
  /** Set while the block is paused; the time left is `endsAt - pausedAt`. */
  pausedAt: string | null;
}

export interface Break {
  id: number;
  kind: 'short' | 'long';
  startedAt: string;
  endsAt: string;
  plannedSeconds: number;
}

export interface Settings {
  focusMinutes: number;
  breakMinutes: number;
  longBreakMinutes: number;
  longBreakEvery: number;
  /** A soft chime two minutes before a block or break ends. */
  headsUp: boolean;
  /** The time of day under the countdown on Focus and Break. */
  showClock: boolean;
  /** When the block or break ends, under the countdown. */
  showEndTime: boolean;
  /** "Done, take a break" on Stop early. */
  earlyBreak: boolean;
  /** "Join the room" on Focus, when a room link is set. */
  focusRoom: boolean;
  /** Focus shows only the step, timer and clock; the buttons appear on hover or a tap. */
  calmFocus: boolean;
  /** A link to focus music (Endel) on Focus. */
  focusMusic: boolean;
  /** Tap the end time on Focus to change it. */
  editEndTime: boolean;
  /** Offer "End the day" when a task wraps up, from `endDayAfter`. */
  endDayOffer: boolean;
  /** Local 24-hour time, HH:MM. */
  endDayAfter: string;
  /** The Break screen shows what's next, with "Start it now" (skips the rest of the break). */
  breakNext: boolean;
  /** Stuck → Skip for now sends the step behind the task's other open steps. */
  skipDefers: boolean;
  /** A body-doubling room, such as a Discord voice channel. '' when unset. */
  focusRoomUrl: string;
  /** Focus music (Endel by default; Brain.fm or anything else). '' when unset. */
  focusMusicUrl: string;
}

/** The on/off features, which the Now, Focus and Break screens need to know about. */
export type FeatureKey =
  | 'headsUp'
  | 'showClock'
  | 'showEndTime'
  | 'earlyBreak'
  | 'focusRoom'
  | 'calmFocus'
  | 'focusMusic'
  | 'editEndTime'
  | 'endDayOffer'
  | 'breakNext'
  | 'skipDefers';

/** POST /api/blocks/:id/finish */
export interface FinishResult {
  /** The fresh block after 'keep_going'. */
  next: Block | null;
  /** The break that started because the block ran its full time. */
  break: Break | null;
  /** Done finished a task that was started as is (its only step was its title), so it's closed. */
  taskDone: boolean;
}

export interface DoneItem {
  stepId: number;
  text: string;
  taskTitle: string;
  doneAt: string;
}

/** GET /api/state: everything the Now, Focus and Off screens need, and nothing more. */
export interface AppState {
  serverNow: string;
  localDate: string;
  /** 'on' while a workday is open. */
  mode: 'on' | 'off';
  /** When off: 'ended' if today's workday was ended by hand, otherwise 'not_started'. */
  offReason: 'ended' | 'not_started' | null;
  /** `hasSteps` is false for a task that was never broken down: it can be started as is. */
  currentTask: { id: number; title: string; hasSteps: boolean } | null;
  /** Only ever the one current step. */
  currentStep: { id: number; text: string } | null;
  block: Block | null;
  break: Break | null;
  /** The next task on today's shortlist that isn't current: offered when a task is done. */
  nextTask: { id: number; title: string } | null;
  /** What the Now, Focus and Break screens need from Settings. */
  timers: Pick<Settings, 'focusMinutes' | 'focusRoomUrl' | 'focusMusicUrl' | FeatureKey>;
  /** It's late enough (Settings → endDayAfter) to offer "End the day" when a task wraps up. */
  endDayOffer: boolean;
}

/** GET /api/today */
export interface Today {
  localDate: string;
  done: DoneItem[];
}

/** GET /api/status: read-only summary for external clients. */
export interface Status {
  localDate: string;
  workdayStarted: boolean;
  workdayEnded: boolean;
  stepsCompleted: number;
  focusMinutes: number;
  activeBlock: { startedAt: string; endsAt: string; paused: boolean } | null;
  activeBreak: { kind: 'short' | 'long'; startedAt: string; endsAt: string } | null;
}

export interface ApiError {
  error: { code: string; message: string };
}
