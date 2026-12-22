# Anker — Project Brief

> **Status:** Phases 1, 1b (breaks) and 1c (ADHD workflow) built, in owner testing. Source of truth for product and architecture decisions.
> **Owner:** Nico
> **Last updated:** 2026-12-22 (UX review: see docs/REVIEW-2026-12.md)

---

## 1. What this is

**Purpose:** help an owner with ADHD focus, beat procrastination and get things done. Every feature is judged by whether it lowers the barrier to starting, keeps attention on one thing, makes time visible or gives a quick sense of progress, all without shame.

A single-user web app that shows **one step at a time**, runs a 25-minute focus block on it, and gives a clear **"workday is over"** moment so evenings are guilt-free.

Phase 2 adds a **breakdown coach** (Claude API) that turns vague tasks into 5–15 minute, verb-first steps and shrinks a step further when you're stuck.

**Done means:** on my phone or laptop I can capture a task, get it broken down, run a 25-minute block on the first step, mark it done or stuck, and end my workday, without ever seeing more than one step on the Now screen.

**Non-goals (MVP):** multi-user, in-app auth, push notifications, calendar sync, analytics dashboards, gamification, recurring tasks, projects/tags, side-task time caps (parked; see §10).

---

## 2. Decisions locked

| Decision          | Choice                                                                                 | Notes                                                                                                                                                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary device    | Laptop browser first, phone PWA second                                                 | Layout is mobile-first but must feel calm on a wide screen too.                                                                                                                                                                                           |
| Access protection | **HTTP basic auth in SWAG**                                                            | The container publishes no port. It sits on SWAG's Docker network, so SWAG is the only way in (§8). On in prod with SWAG's shared login file, at server level since 2026-12-22 (it had been on inside `location /`; older notes wrongly said it was off). |
| Phase 1 steps     | **Typed up front per task**                                                            | Planning happens on the Task screen, where the list is visible. The Now screen only ever shows the first open step.                                                                                                                                       |
| Timer end signal  | Chime, plus a local browser notification if allowed, plus a countdown in the tab title | Not Web Push. If the tab is closed or the phone is locked, the Done/Stuck/Keep going choice is waiting on return.                                                                                                                                         |
| Day boundary      | **Auto-close quietly at 04:00** (configurable)                                         | An open workday is closed at the cutoff with `end_reason='auto'`. No "you forgot" copy, ever.                                                                                                                                                             |
| Language          | English                                                                                | UI and coach.                                                                                                                                                                                                                                             |
| Time zone         | `Pacific/Auckland` (env `TZ_DISPLAY`)                                                  | DB stores UTC.                                                                                                                                                                                                                                            |

---

## 3. Stack

Boring, small, same toolchain as Couchside. Versions are pinned at scaffold time and recorded in `CLAUDE.md`.

|                  |                                                                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime          | Node 24 LTS, TypeScript (strict), pnpm, **single package** (no workspaces)                                                                    |
| Server           | Fastify + `@fastify/static` (serves the built frontend and `/api`)                                                                            |
| DB               | SQLite via `better-sqlite3` (synchronous, no ORM). Plain numbered `.sql` migrations                                                           |
| Validation       | Zod at every API boundary. Schemas are shared by server and client                                                                            |
| Frontend         | Preact + Vite, plain CSS with custom properties. No router library: the screen is derived from server state, plus `#inbox`/`#task/:id` hashes |
| PWA              | `manifest.webmanifest` plus a tiny hand-written service worker that caches the app shell only. The API is always network-only                 |
| Claude (Phase 2) | `@anthropic-ai/sdk`, structured outputs (`output_config.format`)                                                                              |
| Tests            | Vitest for domain logic (day cutoff, timer maths, DST, spend cap)                                                                             |

---

## 4. Data model

All timestamps are UTC ISO strings. `local_date` is the workday's date in `TZ_DISPLAY`.

```
tasks        id, title, notes, status ('inbox'|'current'|'done'|'dropped'),
             created_at, completed_at
steps        id, task_id, text, position, status ('todo'|'done'|'replaced'),
             parent_step_id (set when a step is shrunk in Phase 2),
             source ('manual'|'coach'), created_at, done_at
workdays     id, local_date, started_at, ended_at, end_reason ('manual'|'auto')
focus_blocks id, step_id, workday_id, started_at, planned_seconds (1500),
             ended_at, outcome ('done'|'stuck'|'keep_going'|'abandoned')
breaks       id, workday_id, after_block_id, kind ('short'|'long'), started_at,
             planned_seconds, ended_at                                  (Phase 1b)
settings     single row: focus_minutes, break_minutes, long_break_minutes,
             long_break_every (0 = never)                               (Phase 1b)
             + heads_up (0|1)                                           (Phase 1c)
             + show_clock, show_end_time, early_break (0|1)             (2026-11-17)
             + focus_room (0|1), focus_room_url (https or '')           (2026-11-17)
             + calm_focus (0|1)                                         (2026-11-17)
             + focus_music (0|1), focus_music_url (https or '')         (2026-11-17)
             + edit_end_time (0|1)                                      (2026-11-17)
             + end_day_offer (0|1), end_day_after (HH:MM, '15:00')      (2026-11-17)
             + break_next (0|1), skip_defers (0|1)                      (2026-12-22)
tasks        + planned_for (local date), plan_position                 (Phase 1c)
focus_blocks + base_seconds (length chosen at Start, before any +5 min) (Phase 1c)
             + paused_at, paused_seconds                               (2026-11-17)
```

- At most one task has `status='current'`. The **current step** is its lowest-`position` step with status `todo`.
- At most one focus block is open (`ended_at IS NULL`). The remaining time is always computed from `started_at`, so it survives a refresh, a closed tab or a locked phone.
- **Keep going** closes the block as `keep_going` and immediately opens a new one on the same step.
- **Auto-close** runs lazily at the start of every request, so no cron is needed: if an open workday started before the most recent cutoff, close it at the cutoff and abandon any open block or break.
- **Breaks (Phase 1b):** picking **Done** or **Stuck** once a block's time is up starts a break on the server. Keep going and stopping early don't. After an early Done, a "What now?" choice offers **Take a break** (`POST /api/breaks`) or **Carry on** (added 2026-11-17). Done or Stuck from a paused block never starts a break by itself. Once `long_break_every` blocks (default 4) have run since the last long break, the break is long. A break that runs out is closed lazily on the next request. Starting a block ends any break. Nothing ever starts a block automatically.
- **+5 min** adds 300 seconds to `planned_seconds` of the running block or break. It only works while that timer is still counting down.
- **Today's plan (Phase 1c):** up to 3 tasks with `planned_for` = today's local date, in `plan_position` order. The **next task** is the first planned task still in the inbox. Yesterday's plan stops matching, so unfinished tasks drift back to the inbox quietly. The first workday start of a day also sends a task left current from an earlier day back to the inbox, unless it is on today's plan. On Plan today, **Start with "…"** is offered whenever the current task isn't on the plan.
- **Block length (Phase 1c):** `POST /api/blocks { minutes? }` picks this block's length. Keep going repeats `base_seconds`, without any +5 min.
- **Settings** default to 25 / 5 / 15 minutes and every 4 blocks (`FOCUS_MINUTES` seeds the first). Changes apply from the next block or break.

**Phase 2 additions**

```
coach_sessions id, kind ('breakdown'|'shrink'), task_id, step_id,
               messages (JSON), questions_asked, status ('open'|'accepted'|'abandoned'),
               created_at
api_usage      id, at, coach_session_id, model, input_tokens, output_tokens,
               cache_read_tokens, cache_write_tokens, cost_usd_micros
```

---

## 5. Screens

The Now screen shows one thing. Everything else is one quiet tap away, behind a small `⋯` menu (Plan today, Inbox, Settings, End workday).

1. **Now**: the current step in large type (the task's name small above it) and **Start · 25 min**, with quiet "or 10 min · 45 min". Nothing else.
   - No current task, but something planned: "Next up" and that task, with Start (it becomes current and starts in one tap) and "Change today's plan".
   - No current task and nothing planned: "Nothing picked yet", **Plan today** and a link to the Inbox.
   - Task was never broken down: its title and **Start**. The task itself becomes its one step. A quiet "Break it down first" asks "What's the first step?" instead.
   - Task has no open steps left: "That task is clear", with "Add a step" and "Mark task done". A task started as is never lands here: when Done completes its one step (the step text is the title), the server marks the task done too, the done moment says "Task done." and Now goes on to Next up (added 2026-12-22, ROADMAP 1d.2).
   - **End the day** (added 2026-11-17): from `end_day_after` (default 15:00, local) until the cutoff, a quiet "End the day" joins the states where a task wraps up (Next up, Nothing picked yet, That task is clear) and the "What now?" screen after an early Done. It ends the workday in one tap and shows the Off screen. The server decides (`endDayOffer` in `/api/state`); it has an on/off switch and a time in Settings.
2. **Focus**: the step text and a calm countdown. While it runs, the controls are a quiet row of single-colour icons under the timer: Park a thought (light bulb), +5 and Stop early (square), each with a tooltip and a screen-reader label. When time is up: **Done** / **Stuck** / **Keep going**.
   - **Calm Focus** (added 2026-11-17): while the block runs, only the task, the step, the countdown and the clock show. The other controls (Park a thought, +5 min, Stop early, Join the room, Focus music) appear while the mouse is over them or a key reaches them. On a touch screen, a tap shows them for 5 seconds, and that first tap never presses a button.
   - In Phase 1, **Stuck** asks "What's a smaller first move?" and inserts what you type _in front of_ the stuck step (`parent_step_id` points at it). The stuck step comes back once the small move is done. In Phase 2 the coach takes this over. The stuck screens have the same hidden Inbox and Settings icons in the top-right corner, and what you've typed is still there when you come back (added 2026-11-17). A quiet **← Back** on both stuck screens returns to the block unchanged (the timer, paused or time's up). **Skip for now** (added 2026-12-22, Nico OKed it) ends the block as stuck and sends the stuck step behind the task's other open steps (`deferStep` on finish), so the next block is on something else and the hard step comes back later. A task's only open step stays put. It has an on/off switch (`skipDefers`). Why: every Stuck in real use ended in Skip, and the same step came straight back.
   - **Stop early** offers **Done** / **Stuck** / **Pause**, and a small "← Back" to the timer (simplified 2026-11-17).
   - **Done before time's up**: the done moment plays, then "Nice. What now?" with **Take a break** or **Carry on** (to Now). It has an on/off switch; when off, Done goes straight to Now.
   - **Pause** (added 2026-11-17): freezes the countdown (`paused_at`). Focus shows the frozen time, dimmed, with "Paused", **Resume**, and quiet Done / Stuck / Stop. Resume adds the pause to `planned_seconds`, so the block carries on with the time it had left; paused time doesn't count as focus (`paused_seconds`). +5 min and changing the end time wait until it's resumed. While paused, an inbox icon joins the hidden Settings cog in the top-right corner; Back from either returns to the paused block.
   - **Clock** (added 2026-11-17): the time of day, small and muted, under the countdown on Focus and Break. It also shows when the block or break ends ("14:31 · ends 14:55", 24-hour), which moves with +5 min. On Focus and Break, tapping the end time opens a 24-hour time field (**Set** / Cancel): the block or break then ends at that time and the countdown follows. The new end must be at least a minute away and the timer at most 4 hours long (added 2026-11-17).
   - **Stuck on a task started as is** (its title is the step): Stuck asks "What's the first step?" instead, and the new step replaces the title step (`status='replaced'`). This replaces the separate "Break it down" button (2026-11-17).
   - A quiet **+5 min** sits under the countdown while it runs.
   - **Join the room** (added 2026-11-17): a quiet two-people icon under the timer, above the other controls, that opens the owner's body-doubling room (a Discord voice channel) in a new tab while a block runs. It appears only when a room link is set in Settings. No bot and no posting: Anker just makes it quicker to show up.
   - **Settings shortcut** (added 2026-11-17): a cog in the top-right corner, always hidden until the mouse is over it, a key reaches it or the screen is tapped. It opens Settings; Back returns to the running block.
   - **Focus music** (added 2026-11-17): a quiet music-note icon beside Join the room that opens the music link from Settings (default Endel's focus player, `https://app.endel.io/player/focus`; Brain.fm or anything else works) in a new tab while a block runs. On Android, links to Endel and Brain.fm become intents that open the installed app, falling back to the site in the browser. Just a link, no integration.
   - **Park a thought** (Phase 1c): one field that saves a stray thought to the inbox and returns straight to the timer.
   - **Heads-up** (Phase 1c): a single soft note two minutes before a block or break of at least 5 minutes ends. It can be turned off in Settings.
   - **Done moment** (Phase 1c): Done, and marking a task done, show a check that draws itself with a short rising sound for about a second. There are no points and no streaks.
   - **Break** (Phase 1b): after Done or Stuck at time's up, "Take a break." (or "Time for a longer break.") with a countdown and two quiet, always-visible icons: **+5** and **Skip break** (skip-forward). The same hidden Inbox and Settings icons sit in the top-right corner (added 2026-11-17). When it ends: a chime, "Break's over." and back to Now.
     - **What's next** (added 2026-12-22, ROADMAP 1d.3): under the countdown, a muted "After the break" and the one thing Now will offer (the current step, a task started as is, or the Next up task), and a quiet **Start it now** that starts a block of the usual length on it straight away, which ends the break. Nothing appears when the task is clear or nothing is picked. It has an on/off switch (`breakNext`). Why: in real use most breaks were cut short (5 of 6 by Dec 2026), and Skip break then needed a second tap on Now.
   - **Settings** (`#settings`): focus, break and longer-break minutes, and how many blocks come before a longer break. Under **Features**, an on/off switch for each optional feature: the clock, the end time, the break offer after an early Done, the heads-up chime, Join the room with its room link, Calm Focus, and Focus music with its music link, tapping the end time to change it, and the End the day offer with its time (added 2026-11-17). Every new optional feature gets a switch here, on by default.
3. **Inbox** (`#inbox`): one autofocused text field (Enter saves and clears it) above a plain list of tasks. Tapping a task opens it. Tasks older than 14 days fold under "Show older tasks" (with no count) unless they're current or planned. Planned tasks are tagged "today".
   - **Plan today** (`#plan`, Phase 1c): "Pick up to three, in the order you'll do them." Tap to number them 1–3, with a capture field on top. **Next: check the steps** walks through each planned task on the Task screen (`#review/:n`, "1 of 3"), with the add-step field focused when a task has no steps, so every task gets a concrete first step before the day starts. The last one's **Start with "…"** makes the plan current. A quiet Skip starts straight away. **Start today** on the Off screen leads here.
4. **Task** (`#task/:id`): the title, a step list (add, edit, reorder with up/down, delete) and **Make this my current task**. This is the only place a list of steps appears.
5. **Off**: shown when there is no open workday.
   - After you end the day: "That's the workday done. It's okay to stop now." with a short list of what got done today (steps, not counts or scores).
   - Morning, or after an auto-close: a calm **Start today** button.
6. **Coach** (Phase 2): one question at a time with a text field. When steps are proposed, it shows **only the first one**: "Start with this?" → **Yes** / **Smaller** / **Edit**. The rest are saved silently.

**Visual rules:** dark by default; follows the system when it asks for light, a calm palette, tap targets of at least 48px, a large type scale and generous spacing. No red, no badges, no streaks, no "missed" or "overdue" language, and no counters of what didn't happen.

---

## 6. API

Everything the UI does goes through this JSON API. The UI has no special endpoints, so a future Android app can do anything the web app can.

| Method & path                                   | Purpose                                                                                                                                                                                                                                                   |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET  /api/state`                               | Everything the Now, Focus and Off screens need: workday, current task, **current step only**, open block, `server_now`                                                                                                                                    |
| `GET  /api/status`                              | **Read-only** summary for external clients (below)                                                                                                                                                                                                        |
| `GET  /api/today`                               | Today's done-list (Off screen)                                                                                                                                                                                                                            |
| `POST /api/workday/start`                       | Open today's workday                                                                                                                                                                                                                                      |
| `POST /api/workday/end`                         | Close it and return today's done-list                                                                                                                                                                                                                     |
| `GET  /api/tasks?status=`                       | List tasks                                                                                                                                                                                                                                                |
| `POST /api/tasks`                               | `{ title }` → quick capture                                                                                                                                                                                                                               |
| `PATCH /api/tasks/:id`                          | Title, notes, status                                                                                                                                                                                                                                      |
| `DELETE /api/tasks/:id`                         | Delete a task                                                                                                                                                                                                                                             |
| `POST /api/tasks/:id/current`                   | Make this the current task                                                                                                                                                                                                                                |
| `GET  /api/tasks/:id/steps`                     | Step list (Task screen only)                                                                                                                                                                                                                              |
| `POST /api/tasks/:id/steps`                     | `{ text }` or `{ texts: [] }`                                                                                                                                                                                                                             |
| `PATCH /api/steps/:id`                          | Text, status, `position`                                                                                                                                                                                                                                  |
| `DELETE /api/steps/:id`                         | Delete a step                                                                                                                                                                                                                                             |
| `POST /api/blocks`                              | `{ minutes? }` → start a block on the current step (a task with no steps gets its title as its one step)                                                                                                                                                  |
| `POST /api/blocks/:id/finish`                   | `{ outcome, takeBreak?, deferStep? }` → `{ next, break, taskDone }`                                                                                                                                                                                       |
| `PATCH /api/blocks/:id`                         | `{ endsAt }` → move the running block's end (at least 1 min away, at most 4 h long)                                                                                                                                                                       |
| `POST /api/blocks/:id/pause`                    | Freeze the running block                                                                                                                                                                                                                                  |
| `POST /api/blocks/:id/resume`                   | Carry on with the time it had left                                                                                                                                                                                                                        |
| `POST /api/blocks/:id/extend`                   | +5 min on the running block                                                                                                                                                                                                                               |
| `POST /api/breaks`                              | Start a break now, after the latest block (the early-Done offer)                                                                                                                                                                                          |
| `PATCH /api/breaks/:id`                         | `{ endsAt }` → move the running break's end (same limits as a block)                                                                                                                                                                                      |
| `POST /api/breaks/:id/extend`                   | +5 min on the running break                                                                                                                                                                                                                               |
| `POST /api/breaks/:id/end`                      | End the break now (skip)                                                                                                                                                                                                                                  |
| `GET  /api/settings`                            | Timer lengths and the feature switches                                                                                                                                                                                                                    |
| `GET  /api/plan`                                | Today's shortlist, in order                                                                                                                                                                                                                               |
| `PUT  /api/plan`                                | `{ taskIds }`: replace today's shortlist (at most 3 open tasks)                                                                                                                                                                                           |
| `PATCH /api/settings`                           | `{ focusMinutes, breakMinutes, longBreakMinutes, longBreakEvery, headsUp, showClock, showEndTime, earlyBreak, focusRoom, focusRoomUrl, calmFocus, focusMusic, focusMusicUrl, editEndTime, endDayOffer, endDayAfter, breakNext, skipDefers }` (any subset) |
| `GET  /api/export`                              | Full JSON dump (backup)                                                                                                                                                                                                                                   |
| `GET  /api/healthz`                             | Liveness                                                                                                                                                                                                                                                  |
| _Phase 2_ `POST /api/coach/sessions`            | `{ kind, taskId \| stepId }` → first question or steps                                                                                                                                                                                                    |
| _Phase 2_ `POST /api/coach/sessions/:id/reply`  | `{ text }` → next question or steps                                                                                                                                                                                                                       |
| _Phase 2_ `POST /api/coach/sessions/:id/accept` | Save the proposed steps                                                                                                                                                                                                                                   |
| _Phase 2_ `GET  /api/usage/today`               | Tokens, cost and limit                                                                                                                                                                                                                                    |

```jsonc
// GET /api/status
{ "localDate": "2026-09-24", "workdayStarted": true, "workdayEnded": false,
  "stepsCompleted": 3, "focusMinutes": 75,
  "activeBlock": { "startedAt": "…", "endsAt": "…", "paused": false } | null,
  "activeBreak": { "kind": "short", "startedAt": "…", "endsAt": "…" } | null }
```

Errors return `{ "error": { "code": "…", "message": "…" } }` with a sensible status code.

---

## 7. Breakdown coach (Phase 2)

- **System prompt** lives in `prompts/coach.md`, is loaded at startup and can be tuned without touching code.
- **Model** comes from `CLAUDE_MODEL`, default `claude-opus-5`, using adaptive thinking at `low` effort (these are short, conversational turns).
- **Structured output:** each turn returns `{ "type": "question", "question": "…" }` or `{ "type": "steps", "steps": ["…"] }`, enforced with `output_config.format` and validated with Zod.
- **At most 3 questions**, counted server-side. After the third answer, the server tells the model to propose steps now.
- **Step rules** (in the prompt and checked loosely in code): each step starts with a verb, is physically doable and takes 5–15 minutes. When shrinking a stuck step: one question, then smaller steps, down to 2-minute steps if needed.
- **Tone:** warm and brief, never moralising, one question per turn.
- **Spend cap:**
  - Every call logs its usage to `api_usage`, costed from a per-model price table in `src/server/coach/pricing.ts`.
  - Before each call the server checks today's total against `DAILY_SPEND_LIMIT_USD` (default `1.00`).
  - Over the limit, the coach returns the `limit_reached` error, and the UI falls back gently to the Phase 1 manual prompt ("What's the smallest next step?").
- **API key:** `ANTHROPIC_API_KEY` exists only in the server environment and is never sent to the client or logged.
- The system prompt is probably too short to benefit from prompt caching. Revisit only if `api_usage` shows it matters.

---

## 8. Deployment

- One image, built in multiple stages (build the frontend with Vite, compile the server, then a slim runtime on `node:24-slim`). A non-root user.
- `compose.yaml`:
  - The service `anker` has **no `ports:`** and joins SWAG's external Docker network (name from env, default `swag`).
  - Volume `./data:/data` holds `anker.db`.
  - `restart: unless-stopped` and a healthcheck on `/api/healthz`.
- `docker/anker.subdomain.conf` is a ready-to-copy SWAG proxy conf: it proxies to `anker:3000` with `auth_basic` and `auth_basic_user_file /config/nginx/.htpasswd` (SWAG's shared login, same as the hub). The manifest and icons are exempt from auth so "Add to Home screen" works.
- Env (`.env.example`): `TZ_DISPLAY`, `DAY_CUTOFF=04:00`, `FOCUS_MINUTES=25`, and in Phase 2 `ANTHROPIC_API_KEY`, `CLAUDE_MODEL` and `DAILY_SPEND_LIMIT_USD`.
- **Backup:**
  - `GET /api/export` returns JSON.
  - `docker compose exec anker node src/server/backup.ts` (`pnpm backup` in dev) writes a consistent SQLite `.backup` plus the JSON export into `/data/backups/`, keeping the last 14.
  - Restoring means copying a `.db` back into the volume, as documented in the README.
- Assumption to confirm at deploy time: SWAG runs in Docker on the same host. If it doesn't, publish `127.0.0.1:3000` instead and point SWAG at the host.

---

## 9. Phases

Each phase is deployable and usable on its own. I stop at the end of each one for you to test.

**Phase 1: core loop (no AI)**

1. Scaffold: repo, Fastify, SQLite, migrations, Docker, SWAG conf, export, healthz.
2. Inbox capture, the Task screen with its step editor, and picking the current task.
3. The Now screen and focus blocks (server-side start time, chime, notification, tab title, Done/Stuck/Keep going).
4. Workday start and end, the Off screen, and auto-close at the cutoff.
5. `/api/status`, the PWA manifest and icons, and the service worker.

**Phase 1b: breaks and timer settings** (added 2026-09-25 at the owner's request)

1. A break after Done or Stuck at time's up, with a longer one every 4th block. Chime at the end, then back to Now.
2. +5 min on a running block or break.
3. Timer settings in the app: focus, break and longer-break minutes, and the long-break interval.

**Phase 1c: ADHD workflow** (added 2026-09-25 at the owner's request)

1. Park a thought mid-block without leaving the timer.
2. Today's plan (at most 3 tasks) and "Next up" once a task is done.
3. Pick the length at Start (10 / 25 / 45), and Keep going repeats it.
4. A soft heads-up two minutes before a block or break ends.
5. A brief done moment: a check and a sound, no points.
6. A calmer Inbox: older tasks fold away.

**Phase 2: breakdown coach**

1. Prompt file, Claude client, structured output, usage logging and the daily cap.
2. Breakdown flow from the Task screen ("Break this down") and from the Inbox.
3. Stuck → shrink flow at the end of a block.
4. The coach shows proposed steps one at a time.

---

## 10. Designed for later, not built now

- **Android companion** (Health Connect and app blocking): it would read `/api/status`, sending basic auth credentials through SWAG. No Android code, health integration or blocking logic yet.
- **Side-task time caps:** parked. Nothing in the data model prevents adding a `side_blocks` table later.
