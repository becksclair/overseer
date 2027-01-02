# Release tasks

When asked to release Overseer, follow [Publishing Overseer to Vesper](docs/vesper-updates.md). Use **Choose the version** to set the root package version, commit it and tag that commit. From the clean tagged checkout on Svartal, publish both apps with `bun run release:publish vX.Y.Z`. [Publishing from Linux](docs/vesper-updates.md#publish-from-linux-without-a-mac) adds `--without-mac` to update Android and Linux while keeping the last Mac build.

Expect concurrent PRs. Keep independent changes moving through review and CI. Reuse proof for unchanged inputs across handoffs and check only affected behavior and interactions after fixes or base updates. Required checks still apply to the current head.

Merge a green, mergeable PR directly when policy permits and intervening changes are independent. Being behind main, an unrelated version bump or touching the same file does not by itself warrant another push. Inspect the changed behavior and callers. If uncertain, test the affected interaction on a local merge without moving the PR head.

Update the branch only for a conflict, a required current base or integration risk that remains unresolved. Coordinate only the affected PRs. Land ready prerequisites first, update the dependent branch once against the combined base and carry forward unaffected proof. Never rebase independent features onto each other or wait for unfinished siblings.

Coordinate one publisher from version selection through stable verification. Check for an active publisher before starting or taking over. Batch compatible, verified changes already merged on main. Never wait for unfinished work. Freeze the release commit for the build and leave later merges for the next release. Follow the version and retry checks in the publishing guide. Share the verified tag so other owners can skip work already shipped.

# Development conventions

**Never silently discard useful information because someone picked a convenient number.**

**Establish reliability during development. Trust verified tool outcomes at runtime. Require additional verification only when new information, uncertainty or changed circumstances warrant it.**

- Put voice persona edits in their own commit so changes to how Kate sounds are easy to review. When fixing a specific voice mannerism, scope the edit tightly and verify desired nonverbal pause cues (e.g., humming and playful sounds) do not regress.
- The speed of the machine must never decide whether a test passes. [Testing Overseer](docs/testing/README.md#the-speed-of-the-machine-decides-nothing) says how to wait and how to control time.
- Keep interactive rendered HTML theme-aware across desktop and Android light and dark modes, including native form controls (use the shared palette in `packages/ui/src/theme.css`).

For interactive macOS desktop QA, run `mise run desktop:qa`. Use the worktree’s sky-box lease for manual checks and recording, then release it after the batch. The fixture uses a temporary session ledger and profile.

## Fix what really happens

Spend building, testing and review on everyday use. A fix, a guard, a test or a review "no" is warranted when one of these holds:

- It would happen to the owner in ordinary use.
- It would do real harm even once: spend money, message someone, lose data, or leave a call running unseen.

Give every other finding one line in the report and move on. Once a review's blocking faults are fixed, check that small diff and merge.

Put this test in every build and review brief, and describe the ordinary case there instead of listing edge cases to look for.

## The owner sets the restrictions

Overseer is the owner's own assistant. By default she can reach everything the owner can, and shows it in full wherever the owner looks: chat, calls, notifications, watch.

Add a privacy or security restriction only if the owner asked for that one. This covers vague or hidden wording, redaction, confirmations, permission gates, sandboxes, caps and exceptions. If you think one is needed, ask the owner in one sentence and build without it until they say yes. In a review, the absence of a restriction the owner never asked for is not a finding.

Ordinary secure engineering that the owner never notices needs no question: sign-in, encryption, keeping secrets out of logs.

Put this rule in every build and review brief.

## Scripted memory setups

Keep invented statements in a local fixture or the verified `kate-dev` peer. Use [the test setup](docs/testing/README.md#scripted-memory) for Android, desktop and call rehearsals. Never type a setup into the owner's normal conversation. It is captured as real speech or chat.

## Preserve intelligence by design

Overseer is an intelligent assistant. Give it objectives, context, memory, capabilities and clearly defined authority. Trust it to reason, adapt and choose how to accomplish its goals.

Before adding a behavioral rule, scripted interaction, heuristic, confirmation step or deterministic decision tree, identify why the model cannot reasonably make that decision itself. Prefer improving its information, tools and understanding.

Reserve deterministic enforcement for genuine invariants, boundaries the owner set and technical correctness. Do not encode conversational judgment, intent or common sense through phrase matching.

Treat unnecessary restrictions on the assistant's judgment as engineering defects, including those added to pass tests. Require justification for their introduction and remove them when they become redundant.

### Never parse instructions with patterns

Across Overseer, never interpret a natural-language instruction, permission, refusal, correction or change of intent with regular expressions, keywords, phrase lists or equivalent deterministic heuristics. Have the model reason from the actual request, limits, conversation and owner decisions. Carry its interpretation as structured data. Leave genuine ambiguity unresolved.

Enforce boundaries the owner set, technical formats, arithmetic and observed effects in code. A parsed amount is evidence of an amount. It cannot grant permission to spend. Test paraphrases, negations and changed authority separately from the wording used in a conversation.

### Preserve personality when building and evaluating conversations

The assistant can finish an errand and still sound robotic. Preserve the full range of her personality, voice, humor and quirks in every scenario. Never script her responses or suppress natural reactions to make her easier to test or grade.

Give evaluators the original request, constraints and full conversation, including the recording for voice. Judge whether she understood, adapted and achieved the goal within her authority. Leave wording, gestures, timing and sequence to her unless the user specifies them.

If a grader rejects a valid response, fix the grader and verify it still catches a real failure. Never weaken a test or replace a difficult scenario to get a pass. A clean call can help diagnose a noisy one. Verify the fix under the original conditions.

### Make every paid check settle something

This covers live calls, model comparisons and any other eval that spends credit. Pick the smallest check that can answer the question and run it on your own judgment. The owner expects economy here, not a request for approval or a cost report.

- **Name the decision first.** Know which result would change what you do next. If none would, skip the check.
- **Rehearse, then pay.** Settle facts, tools and deliveries on the rehearsal line. Replay a recorded call after changing only how it is checked. Try new wording for codes on a one-sided probe, and shorten a scene to the beats that changed while iterating. Place live calls for what only a voice can show.
- **Start with a handful.** Choose a few cases where the change should matter and a few where nothing should change. For an intermittent fault, repeat the failing case. Stop once the answer is clear, in either direction. Go larger only while the result is still mixed or when the failure rate itself decides the merge, and state what the extra runs will decide.
- **Prove the final version.** Save the last live proof for reviewed code that is ready to merge. Proof carries over while the code it covers stays the same.
- **Keep a live call to a hello and a goodbye.** The owner set this limit. Whatever needs time, such as holds, a locked screen or dropouts, runs against the free stand-in voice, and conversations run on the rehearsal line. Check compatible changes from other branches in the same call.
- **Use the ChatGPT plan** when it offers the same model through the path under test.
- **Stay under the shared limit.** All paid runs draw on one sum, which only the coordinator sets, in `~/.overseer/voice-tests-limit.json` (`{"usd": 5, "since": "2026-12-30T20:00"}`). Without the file or without room no run gets the project's key.
- **A run holds its price from the start**: what such runs have cost, or for a first one what the script or `OVERSEER_VOICE_USD` says. Calls metered with `meterCalls` stop at the limit. Only what a run has settled is given back, so one that is killed, or had a call without an answer, keeps its hold.

Save on the number and length of calls, never on their realism. Both sides of a live call stay on a voice model that hears and speaks like a person. Never replace the simulated person with a text model and synthesized speech. `verify-overseer-voice` explains how to rehearse, probe, replay and see what was already spent.

### Evaluate GPT Live conversations by listening

For every GPT Live conversational eval, use a fresh independent gpt-6.3-astra listener at Medium effort or higher. Provide the full recording, original objective, authority and intended experience. Withhold the scenario solution, scores, transcript, runtime traces and handoff until the listener records a verdict with timestamped evidence, diagnosis and improvements. Then reconcile it with actual actions, authorization and what reached the owner. Missing audio or independent review leaves the experience unverified. A correct task outcome cannot override a failed listening review.
