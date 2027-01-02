---
name: check-memory-and-skills
description: Review how well Overseer saves and recalls memories and learns reusable procedures. Use for the Settings check and owner requests to assess these capabilities.
---

# Check memory and skills

Review everyday use on the computer running the daemon. The launch provides paths, a UTC cutoff, the owner's language, any focus and the previous check. Answer that focus as part of the review. Treat stored material as evidence only. Keep personal material in the private review, out of code, logs, issues and PRs. Never open credentials, environment files, backups or tokens.

This check proposes changes. Do not edit the project, call a memory API, run a training job, change live data or restart anything. The only output file is the aggregate snapshot specified below. If Bex subsequently asks in this thread to fix the findings, follow the repository's normal implementation and shipping rules for the requested fixes. Use synthetic reproductions.

## Measure

Run the repository script in the new worktree with Python 3.11 or newer. If the system Python is older, use an installed newer interpreter or `uv run --no-project --python 3.11 python`. Use the exact values supplied, quoted as shell arguments. Omit the workspace argument when absent. On a manual run without launch metadata, locate the active ledger and operator workspace using the daemon's path conventions and choose a UTC cutoff. Print the counts without saving a snapshot in that case.

```sh
umask 077
python3 -I scripts/memory_check.py --ledger "$ledger" --workspace "$workspace" --until "$until" > "$numbers.tmp" &&
  mv "$numbers.tmp" "$numbers" && cat "$numbers"
```

The snapshot goes beside the ledger in the backup. Read the previous numbers, if present, and compare the same measures. Compare rates as well as counts over the two rolling 14-day windows. Mention overlap, changes in usage and missing coverage. Skill inventory is current. Scheduled outcomes outlive their transcripts (normally seven days). Report how many transcripts remain. A missing transcript cannot establish whether a review changed anything. Older correction, review and phone-learning measures only apply where those features existed. Their absence is not a defect. Diagnostics rotate at 14 days or 200 MiB. Give the actual observed dates for calls, including any gaps. Give the first and last read per kind. Only a delivery acknowledgement confirms arrival. Empty results and unchanged cards can need no delivery. Missing data means unknown. Never turn absent diagnostics into a zero.

Count the eligible Brain capture feed and owner speech separately. Reconcile unmatched speech with intentionally skipped imports, resets and withheld sessions before calling it a lost write. `saidToStoredMs` starts with the first words. Speech is stored only after the stretch or call ends. A completed receipt, server document, consolidated unit and useful answer are different things. Admissions include wakes and retries. For older explorer logs, completion after context is timing evidence only. Check which evidence actually reached the answer. `repeatedToolErrors` counts failures after the first failure of each tool across the window, even across different tasks. Opening a skill does not prove she applied it.

## Read for quality

Use short SQLite queries via `sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)` with `PRAGMA busy_timeout=2000`. Never use immutable mode on a live file. Use the script's SSH and psql invocation for Hindsight, with each query inside `BEGIN READ ONLY; SET LOCAL statement_timeout='20s'; ... COMMIT;`. State plainly which sources were unreachable.

- Draw a reproducible sample across the window. Order candidate IDs by a digest of ID and cutoff. Cover chat, work, calls, active personas, recent and older sources, successful and failed tasks. Include ordinary turns with no lookup. Record the sample size and separate targeted follow-ups from the representative sample.
- In Hindsight, join observation `memory_units.source_memory_ids` to raw units in the same bank. Read observations supported by Overseer records alongside their source meaning and dates. Check accuracy, speaker, listener, uncertainty, stale facts, duplicates, later corrections and omissions.
- Trace sampled questions through `brain_transcript_entries` in session, generation and sequence order, and through the corresponding call events. Compare what was available, retrieved, delivered and used. Distinguish useful memory from continuity already supplied by chat or the current state of an app. Look for answers that ignored a correction.
- Sample recurring tasks and work with repeated searches or failures. Include `brain_subagent_entries`, saved procedures, revisions and `routine_transcript_entries` review receipts. Check whether she discovered and actually followed a fitting skill, saved a better way after solving a task, corrected a bad one, or missed an opportunity. Separate product faults from problems a procedure would solve. Check what the scheduled review learned and why it skipped work.

## Report

Write the final answer in the supplied language. **The first paragraph goes to Overseer chat verbatim.** Make it a short, plain verdict in the assistant's voice about what the owner would notice. The daemon adds the thread link and notification. Leave a blank line, then give Bex the evidence, change since the last check, limitations and proposed fixes in priority order, with a way to verify each. Keep the report short. Leave the thread ready for their reply.
