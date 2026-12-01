# ADR 0004: Durable Bot Clock, Routines, Watch Rules, and Desktop/Remote Topology

- **Status:** Accepted
- **Proposed:** 2026-11-29
- **Accepted:** 2026-12-01
- **Evidence:** `apps/control/src/ledger.ts`, `apps/control/src/watch-rules.ts`, `apps/control/src/main.ts`

## Context

Two structural gaps prevent Overseer from behaving like a reliable personal bot today:

1. **No daemon-owned clock or durable watch state:** Scheduled workflows (such as the daily `kate-learn` review) depend on T3 Code scheduled tasks, and `WatchRulesBroker` (`apps/control/src/watch-rules.ts`) stores its rules, seen-event IDs, and unread queue purely in memory—losing state on every daemon restart.
2. **Desktop-coupled daemon lifetime:** On macOS, the desktop app owns the bundled `overseerd` process (`--desktop-owned`), and already hides the window on close. Like other desktop bot apps, scheduled tasks should run whenever Overseer is running (in-window or menu-bar tray) and stop cleanly on full Quit—while still allowing users to point the desktop app at an always-on headless `overseerd` host when they want 24/7 execution.

Separately, `apps/control/src/ledger.ts` has grown to ~7,100 lines and `SCHEMA_VERSION = 30`. Adding brain transcripts, scheduler tables, and watch-rule persistence directly into `ledger.ts` would make maintenance and migrations unnecessarily brittle.

## Decision

1. **Shared SQLite database file, separate store/migration modules outside `ledger.ts`.**
   Keep all daemon persistence in Overseer's single SQLite database file (for atomic cross-table transactions across sessions, runs, routines, and transcripts, plus single-file backup/reset), implemented as focused store modules that receive the ledger's shared connection and transaction. The ledger coordinates the database schema version. Keep feature SQL in modules outside `apps/control/src/ledger.ts`:
   - `routines` and `routine_runs` (scheduler state)
   - `watch_rules` and `watch_events` (durable `WatchRulesBroker` state)
   - `brain_transcripts` (ADR 0001 `agent.state.messages` + `thinkingSignature` store)
2. **Run schedules inside `overseerd` with SQLite transactions.** Use `Bun.cron.parse(expression, from, { tz })` to compute due times. The daemon arms the timer while it is running.
   - Store Zod-validated routine definitions (Markdown-authored or created via internal self-control tools, parsed with `Bun.YAML`), explicit IANA time zones (defaulting to host zone at creation so travel or remote hosts never shift routines unexpectedly), `next_due_at`, model/tandem routing (ADR 0002), tool allowlists (ADR 0003), and a per-routine `missed_run_policy` (`coalesce`, `skip`, or `run_once`).
   - On wake, atomically claim the due occurrence in `routine_runs` with a `UNIQUE(routine_id, occurrence_key)` constraint and advance `next_due_at` in one SQLite transaction **before** launching the brain turn. The transaction guarantees at most one claim per occurrence. A claim alone does not establish that a run finished or an external effect happened.
   - A one-shot reminder creates one durable item shared by the user's Overseer clients. Insert it under the occurrence key and complete the run in the same transaction. Acknowledging it on any client clears it on every client. If the daemon was stopped at the due time, deliver the item on return, marked overdue with its original due time. Reconnecting clients reconcile the same item by ID.
   - Recover the local reminder by its occurrence ID. If an external effect has no conclusive receipt after reconciliation, mark the run indeterminate, pause and notify the user.
   - **Proven patterns adopted from T3 Code's scheduled task runner:**
     - **Startup recovery before arming the scheduler (`forkParked` pattern):** Recover claimed and running occurrences before arming the timer. A claimed reminder with no committed item can finish the same occurrence. Reconcile a running external action against its receipt before deciding whether work can resume.
     - **CAS edit / run-state separation:** Routine definition edits never overwrite `last_run_*`, `run_count`, or a concurrently advanced `next_due_at` unless `schedule`/`enabled`/`timezone` changed; `requireExisting` prevents stale edits from resurrecting deleted routines; `clientRequestId` deduplicates create retries from voice/tools.
     - **Zero-SQL idle backstop (`DueHint`):** Cache `(version, nextDueAtMs)` in memory (invalidated on any routine write, with a 10-minute backstop) so idle ticks perform zero SQLite reads.
     - **Dual overlap protection:** Combine an in-process per-routine lock (skip scheduled overlap, reject manual overlap) with a persisted queued/running check so slow routines never pile up duplicate runs.
     - **Stable UI ordering & bounded push:** Sort routines by `created_at DESC, id ASC` (never `updated_at`) so rows do not jump during runs, and push list-dirty updates through a `sliding(1)` signal.
     - **One-shot (`once`) ergonomics:** Reject past `runAt` on create/enable, keep manual `runNow` from consuming a future one-shot firing, and auto-disable/archive spent one-shots after completion.
   - **T3 pitfalls explicitly avoided:** Unlike T3 (which stores only `last_run_*` on one table, uses host-local timezone only, hardcodes a 10-minute `fixed_time`-only missed-run cutoff, and allows scheduled runs to call `schedule_task`), Overseer keeps a dedicated `routine_runs` history table, per-routine IANA timezone, explicit `missed_run_policy`, and structural stripping of routine-mutation tools plus tool/token budgets on routine entry.
   - Route both scheduled routines and event-triggered watch rules through the same durable run entry point.
   - Prove the clock first with a daemon-native reminder that survives a restart and works with T3 offline. Migrate `kate-learn` when its evidence reader and skill writer work without T3. Keep one scheduler active for that routine at cutover.
3. **Persist `WatchRulesBroker` state durably.**
   Back `WatchRulesBroker` with SQLite so user rules, `seenEventIds` deduplication, and unread notifications survive daemon restarts. Adopt T3's **coalescing window** (`coalesceKey` + `coalesceWindowSeconds`, mapped to `WatchEventInput.subjectId`) to collapse rapid bursts on the same subject into one run, and **bucketed retention** (separate caps for delivered alerts vs. suppressed/deduped events) so noisy suppressed traffic never evicts real alert history. Route ambiguous-event triage to the configured cheap lane (or existing `Decisions` fallback).
4. **Desktop tray lifecycle + optional remote `overseerd` endpoint:**
   - On macOS, closing the Overseer desktop window drops the app to a menu-bar / tray state so the bundled `overseerd` continues running scheduled tasks, watch rules, and notifications; **full Quit exits Overseer and stops scheduled tasks cleanly** (matching standard desktop bot behavior).
   - Ship the local reminder first. As a separate follow-up, expose a single daemon connection mode in desktop settings: **Local bundled `overseerd`** (default) vs. **Remote `overseerd` URL + token** (reusing the authenticated HTTP/WebSocket control contract already proven by Android over Tailnet).
   - Dropping the T3 startup gate (Stage 1) makes headless remote `overseerd` immediately viable; coding work degrades gracefully when the Mac's T3 instance is unreachable.

## Consequences

- **Positive:** Atomic transactions across sessions, routines, and transcripts without expanding `ledger.ts`. Routines, reminders, and watch rules work independently of T3 Code and survive daemon restarts and laptop sleep without duplicate firing. Desktop lifetime semantics stay predictable (runs while app is open/in tray, stops on full Quit), and a remote daemon keeps its own clock when a desktop client disconnects or quits.
- **Negative / Risks:** Laptop sleep or full Quit pauses local scheduled tasks until wake/relaunch (handled cleanly by `missed_run_policy` and mitigated by the optional remote `overseerd` mode).
