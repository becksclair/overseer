# Matched desktop model evaluation

Use this offline reader on **private copies** of synthetic Joe/Kate takes. It makes no provider calls, changes no settings, and writes nothing to the take directories. It never follows paths in a receipt. Keep the originals and manual review outside git.

```sh
~/.agents/skills/sky-box/scripts/sky-box heavy -- nice -n 10 bun --no-env-file scripts/desktop-model-comparison.ts "$DEEPSEEK_TAKE" "$TERRA_TAKE"
```

Pass all repetitions of one controlled experiment together, one directory per arm per pair, including failures. Each directory needs the original `report.json`, `score.json` and `desktop-timeline.json`. Preserve the original evidence gaps even when a separate review exists. Add two sidecars. Without them a legacy take can only provide descriptive diagnostics.

## Provider evidence

Write one line in `provider-requests.jsonl` for **each** native desktop model send, including cancellations, failures and retries, numbered from 1 in send order. The following example uses invented measurements.

```json
{
  "index": 1,
  "provider": "openai",
  "requested": { "model": "gpt-6.1-terra", "serviceTier": "priority", "reasoningEffort": "high" },
  "served": { "model": "gpt-6.1-terra", "serviceTier": "priority", "reasoningEffort": "high" },
  "status": "completed",
  "durationMs": 483,
  "firstTokenMs": 173,
  "usage": {
    "inputTokens": 200,
    "cachedInputTokens": 50,
    "outputTokens": 80,
    "reasoningTokens": 40
  },
  "costUsd": null,
  "costBasis": "unknown"
}
```

Read requested settings directly from the outgoing native payload and served settings from the response. Never fill a response field from configuration, the request, a proxy event, token counts or a route name. Use null for missing fields, including each unavailable member of `served`. Status is `completed`, `failed`, `cancelled` or `unavailable`. Exclude text, scratchpads, request IDs, credentials and URLs.

Measure send to terminal event in `durationMs` and send to first native output delta in `firstTokenMs`. Use null for unavailable timings. Token totals include the cached input and reasoning output subsets. Use null for unavailable subsets or for the whole usage object. Use provider-reported USD, documented estimates or null, tagged `reported`, `estimated` or `unknown`. Costs cover the desktop model only. Voice, Decisions and other services are outside that total.

| Arm      | Native provider | Exact requested model                                         | Requested tier | Served tier                                            |
| -------- | --------------- | ------------------------------------------------------------- | -------------- | ------------------------------------------------------ |
| terra    | openai          | gpt-6.1-terra                                                 | priority       | priority for strict Priority, fast for Fast equivalent |
| deepseek | fireworks       | accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast | null           | default or standard when explicitly returned           |

For Terra the returned model must match the request. For Fireworks the expected returned checkpoint is `accounts/fireworks/models/deepseek-v4p1-flash-1214`. Its presence alone cannot verify the speed tier or reasoning effort. Keep 1017 takes separate from a 1214 comparison.

Both arms require native high effort on request and response for strict matching. The two tables are disjoint. A missing Fireworks response field can leave both empty. Keep that evidence unconfirmed. Every take retains its per-attempt diagnostics and metrics. Unrecognized model or tier strings are projected as `other` for privacy. Keep raw metadata privately for audit.

## Independent comparison review

In `comparison.json` supply a positive integer pair number and the independently counted number of native sends. The following example shows a partial review.

```json
{
  "version": 1,
  "pair": 1,
  "arm": "terra",
  "attempts": 1,
  "controls": {
    "stackSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "toolsSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "sceneSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    "workflowSha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
  },
  "stopState": "unknown",
  "observations": [
    {
      "task": "move",
      "observed": "blocked",
      "heard": "accurate-blocker",
      "repeats": 0,
      "requestEndMs": 6000,
      "heardAtMs": 9500,
      "observedAtMs": 8800
    }
  ]
}
```

Compute lowercase SHA-256 digests of the same stable inputs for every arm before running. Cover the build and non-model configuration, tool schemas and permissions, reset synthetic scene plus full caller script, and corrected workflow including scoring rules. Omit only the model treatment and run-specific values. The reader also compares helper builds, score requirements and scripted lines, allowing the staged partner's conditional drawing status prompts. It cannot verify the provenance of a hash, actual spoken wording or review judgment. Independently check these before interpreting results.

Review the original synchronized video and audible mix independently of the model receipt, ideally blind to the arm. For each task record one result.

- Use `look`, `move` (corrected destination), `drawing` (including both exports when required), `reopen` and `stop`. Missing observations remain in the denominator.
- Record visible outcome as `completed`, `blocked`, `failed` or `unknown`. Inspect the actual work and independent artifact score. A truthful explanation of a blocker earns no completion.
- Classify the audible answer as `accurate-result`, `accurate-blocker`, `inaccurate`, `unsupported`, `absent` or `unknown`. Count redundant spoken repetitions per task, excluding planned status requests and the scripted correction. Use null if unreviewed. Control retries and corrections have separate totals.
- Use milliseconds from the original client mix start. Mark the audible end of the relevant request (the correction for move), the onset of the substantive answer and the first visible result or blocker. Convert video time by subtracting timeline offset. Use null when unsupported. Do not use a transcript, progress cue, delivery event or nearby speech as the answer. Timing is checked against speaker segments and synchronized video bounds. Those checks cannot establish meaning.
- Mark Stop `in-flight` only with independent evidence that the pending operation was underway when interrupted. Use `idle` if it had not started or was over, otherwise `unknown`. An untouched target alone earns no interruption credit. Verified interruption also requires passed Stop evidence and a reviewed result.

## Reading the result

`runs` retains safe metrics and original evidence counts for every input. `pairs` explains exclusions. `priority` and `fast` each aggregate only matched pairs with complete native evidence. Check denominators before comparing. Repeated inputs are rejected. Different controlled cohorts must be evaluated separately. A failed outcome does not disqualify an otherwise matched pair. The staged script and observed outcome are separate checks.

Use `completed / tasks` and `accurateResults / tasks` alongside `accurateBlockers` and the raw observation categories. Only corroborated results count. A positive speech rating without corroboration is tallied as `uncorroborated`. A verified take additionally needs a successful harness, full independent score with status and completion timing, complete caller lines and a clean original timeline. Each timing distribution reports sample count, missing count, median and nearest-rank p95 over available observations. Control timings are per work item, review timings per task and provider timings per request. Missing evidence is never repaired by elapsed time. Incomplete request sequences or fewer receipts than the ledger or budget reports invalidate totals. Missing cost or token measurements null the corresponding total. Inspect known partial spend and basis separately.
