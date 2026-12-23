# Worker results and worker models

Prototype. It is not released, and Bex's hold on model routing still applies.

A background worker reads the bulky material and returns a short result. Kate keeps the result, uses
it as her answer and goes back to the worker for a detail it left out. Settings decide which model
does which kind of work.

## What Kate receives

A worker files its result with `report_result`. Every path delivers the same line:

```text
[ag_7c1f4e0a52d1] Ochre East hire balance. Answered: Open hire is €301.20 before the bank charge and
€308.20 with it, so it fits the €350 ceiling. Decided by: R212 and R189 net hire less the early
rebate, plus VAT. R135, R185 and R111 completed payments of €450. R220 the €7 charge. The duplicate,
the declined payment and the bond do not count. No open points reported. From ochre-east at
export-2026-12-23. Worker profile: investigator.
```

The synthetic file behind it has 120 records and 18,351 bytes. The line has 448 bytes.

| Outcome     | Set by | Meaning                                                              |
| ----------- | ------ | -------------------------------------------------------------------- |
| `answered`  | worker | The evidence supports a decision. The deciding records are required. |
| `empty`     | worker | It looked in the right place and nothing is there.                   |
| `unknown`   | worker | The evidence does not settle it. What is missing is required.        |
| `failed`    | code   | The worker broke off. This says nothing about the answer.            |
| `cancelled` | code   | It was stopped before it had an answer.                              |
| `unfiled`   | code   | It finished without filing. Kate gets its plain text, as before.     |

A result filed before a turn breaks off stands. A report that is too long, or that names another
project, is refused with the reason, so the worker can correct it. Nothing is cut silently.

## Who holds what

| Part                             | Job                                                                      |
| -------------------------------- | ------------------------------------------------------------------------ |
| `WorkerResultStore`              | The facts: one row for each worker turn, keyed by the worker's `agentId` |
| `AmbientSlots`, source `results` | Delivery to a live call, and working out what changed for a Brain turn   |
| `contextPointers`                | Unchanged: an index of what exists, without content                      |

There is one copy of each result, so a correction or a withdrawal has one place to happen. Copying
results into the pointers would add a second copy, and that index deliberately carries no content.

The Brain gets a result from the tool call that waited for it. If the worker ran in the background,
the next Brain turn carries it in `background`, which is untrusted and stays out of memory capture.
It counts as told only after the Brain accepts the turn.

- **Correction.** Only the change is sent. The old result is named by handle and number and its text
  is not repeated.
- **Newer revision.** `source` binds a job to an exact project and revision. A later job on that
  project with another revision marks earlier results out of date. Similar names never match.
- **Compaction.** Both the call and the Brain thread are told again.
- **Revoked access.** Disabling a plugin withdraws the results of workers that used it, and their
  handles stop opening.
- **Reopening.** `send_input` resumes the worker with its own history, also after a restart. Access
  is checked again. An answer to a detail leaves the filed decision unchanged.

Phone calls, public personas, excluded sessions and anyone but the owner receive none of this. Their
workers answer in plain text, as they did before.

## Which model does what

Settings → Worker models, shared by Mac, iPad and Android through
`GET` and `PUT /v1/settings/worker-profiles`.

| Profile              | Default                               | Billing      |
| -------------------- | ------------------------------------- | ------------ |
| Everyday work        | DeepSeek V4.1 Flash, Low              | By use       |
| Investigations       | GPT-6.1 Terra, Medium, Fast requested | ChatGPT plan |
| Complex optimization | Claude Sonnet 5.6, Medium             | By use       |
| Business calls       | GPT-6.1 Terra, Low, Fast requested    | ChatGPT plan |

Kate reads each description with its model, effort and billing, and chooses with
`spawn_agent({ profile })`. No code looks at the wording of a request. Without a profile, the usual
worker model runs. The descriptions carry the evidence: in the earlier experiment Terra gave the same
wrong optimum twice and was confident both times. Kate is told to pick the optimizer from the start,
because a worker cannot be relied on to hand such a job over.

- A profile whose model has no credential is refused before anything is sent. No other model is tried.
- An optional monthly limit covers workers started from a profile on models billed by use. It is
  checked before each turn, so a running worker can finish over it. The default is no limit.
- The requested tier and the tier the provider reports are stored separately. Codex can report
  `default` for a priority request that did run faster.
- **Business calls is only a saved setting.** No call reads it.
- A plugin skill that names its own model or effort still overrides the profile for that turn.

## What is proven

Tests with synthetic workers and a loopback provider cover delivery by all three paths, every
outcome, correction, staleness, compaction, revoked access, reopening after a restart, the settings,
the limit and both tiers. The settings page was rendered in Chromium with the desktop and Android
styles, in light and dark.

## What is not

- **No model has run with this.** Whether workers file good reports, whether Kate uses a valid result
  every time, and whether she picks the right profile are untested. In the experiment, one valid
  result was ignored and one empty result left a request unhandled. The wording addresses both cases
  and the evidence is still to come.
- **No live call was placed**, so nobody has listened to how she uses a result.
- **The Android and iPad bridges were not compiled**, and the page was not opened in the native apps.
- **General workers have no tools for reading.** Kate still has to paste local material into the
  request, so the saving applies to plugin workers and to follow-ups. Giving general workers read
  access widens what they can reach and is a separate decision.
- Staleness is known only within one session, and only when a job names its project and revision.
