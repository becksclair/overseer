# Synthetic operator comparison

Run the offline checks with `bun --no-env-file test scripts/comparison*.test.ts`. Set
`COMPARISON_LOOPBACK=1` to include two local WebRTC peers, a timed oscillator and a close
receipt. This requires the Chromium build already used by Playwright.

## Live prerequisites

Live mode uses paid services and creates disposable stock projects. Obtain a budget and
permission first. Use an existing supported T3 login with subscription access to Codex
Astra High at standard speed and Claude Haiku. No login is refreshed. Run serially in a
dedicated checkout with a minimal environment, no personal MCP or memory connectors, no
saved memory generation or lookup, and no active external capture. Verify those conditions
in the providers and T3 before running. The CLI checks environment variable names, running
capture scripts and project MCP registration. These checks cannot enforce host isolation
against other tools exposed by a full-access stock account.

Pass only HOME, PATH and OVERSEER_FIREWORKS_KEY_FILE. Voice also needs OPENAI_API_KEY and
COMPARISON_ASR_PYTHON pointing to an existing Python installation with mlx_whisper and cached
whisper-large-v3-turbo weights. Recognition runs offline. The synthetic input uses macOS
Samantha. Chromium sends a generated track with audio output disabled. Provider recording
is disabled and the harness keeps received sound in memory only.

Choose one command per run.

```sh
bun --no-env-file scripts/comparison.ts --live text
bun --no-env-file scripts/comparison.ts --live coding
bun --no-env-file scripts/comparison.ts --live voice
```

All modes share the checkout's ignored `.overseer/comparison/spend.sqlite`. Keep that file
through retries. The meter rejects reservations above $9.25, leaving $0.25 of the $9.50
allocation. Each attempt reserves its upper estimate before transport. Missing Fireworks
usage and unconfirmed Live shutdown keep their reservations. Confirmed sessions use the
larger of elapsed time and reported seconds at the active rate, including a startup floor
and margin. Decisions retain the full estimate. The cumulative microdollar figure includes
holds and excludes subscription quotas. Recheck prices and limits before a new campaign.

The Fireworks arm requests DeepSeek V4.1 Flash 1214 Ultrafast. The budget guards here and in the desktop voice harness retain the higher 1017 uncached rates ($1.20 per million input tokens and $4.80 per million output tokens) as conservative ceilings. These estimates exceed the [1214 Ultrafast preview rates](https://docs.fireworks.ai/serverless/pricing). Use provider receipts for actual charges.

## Reading the evidence

Each pair reverses the previous order. Each arm gets a fresh in-memory control ledger,
explicit generation driver and fresh operator context. Text measures arithmetic, same-thread
recall and one watch count. There is no external memory client. Brain lists rules through
its tool. Stock reads a frozen JSON export in the synthetic Git root. These paths differ
in work and permissions. The coding case checks for zero launches before the request,
one Haiku job afterwards and a specific file change.

Fireworks first token measures the first observed nonempty streamed delta, including
reasoning or tool use, from request start. First answer excludes tool responses.
Stock exposes polled assistant text which can include commentary. Missing native times
stay null. Check final correctness, reply count, route, reads and fixture integrity
separately.

Stage 3 voice accuracy passed on 2026-12-15. Compare the audible answer with
the tool result and verify a single matching read. Acknowledgments and natural
wait cues are expected. Flag wrong, contradictory or repeated counts. The two
nonzero checks and all four recorded zero follow-ups gave the right count.
The strict one-word diagnostic scored 0/4 on the follow-ups because each had
extra speech. Keep this score separate from accuracy. It does not block release.

Voice times start at the end of the same synthetic clip in each arm. The callback
duration starts at delegation. A strict audio match requires a matched callback and recognition
of the expected count alone in both the final segment and the whole post-callback window.
Earlier sustained audio blocks a clean match even if recognition misses it. A separated
count can still have a diagnostic `finalCountMs`. The scorer withholds timing when
14–28 quiet 10 ms frames separate sounds within the final segment. Longer pauses
split it. A shorter pause can hide an acknowledgement if the recognizer also drops
it, so even a clean `heardMs` may time that cue. Check the actual audio before
quoting an onset. A failed recognition pass leaves the answer unverified.

The onset uses 10 ms energy windows in 32 ms decoded blocks. This estimates arrival in
the browser, excluding speaker and room delay. Check transcript and operator scores
separately. An ASR mismatch alone cannot establish what a human would hear.
