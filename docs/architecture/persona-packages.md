# Persona packages and spoken execution

## Package and snapshot contract

Overseer bundles two repository-owned persona packages under `packages/personas/personas`: neutral
Base and personal Sky. Each package contains a strict `persona.json`, `live.md`, and `operator.md`.
The current selectable packages are revision 3. Each names one voice
per [voice provider](voice-providers.md); voice selection remains package metadata so later revisions
may diverge without changing the wire schema.

The daemon loads packages once at startup. It rejects invalid UTF-8, NULs, missing or oversized
prompts, invalid IDs or voices, duplicate IDs, path traversal, reserved Overseer context delimiters,
and changed content under a known `(persona ID, revision)`. Prompt changes therefore require both a
revision bump and daemon restart.

Creating a voice session stores a complete owner-only snapshot alongside the session and its
exclusive OpenCode binding:

- identity, revision, display name, description, and `memoryNamespace`;
- provider voice IDs;
- raw and effective live/operator prompts;
- manifest, prompt, effective-prompt, and package hashes;
- creation timestamp.

Package edits affect only sessions created later. Resume, reconnect, and Reset use the exact stored
snapshot; Reset rotates the OpenCode thread and context epoch without changing persona identity or
prompt bytes. Existing schema-21 sessions migrate to a frozen Base revision 1 compatibility snapshot,
while global defaults migrate to Sky. Stored Base/Sky revision 1 or 2 sessions remain resumable even
though only revision 3 is selectable. `memoryNamespace` is forward-compatible metadata only; it does
not enable Honcho retrieval or autobiographical-memory writes.

Prompt bodies remain in the owner-only SQLite database. They do not enter catalogs, timeline events,
logs, metrics, deletion receipts, or Android storage. The authenticated owning client receives only
the live provider configuration needed for its selected provider. The operator projection is sent
only to the session-owned OpenCode thread.

## Prompt composition

Persona-authored projections are composed with immutable code-owned contracts:

- the live projection defines identity, conversational style, and faithful delivery; the runtime
  contract owns execution routing, steering, cancellation, approval, progress, and result-integrity
  rules;
- the operator projection defines persona-informed judgment and provenance; the runtime contract
  retains host authority, approval boundaries, truthfulness, and the prohibition on impersonating the
  voice persona.

The Brain uses the operator projection for Base, for the public personas and on calls with other
people. On the owner's calls with Kate, in either of her voices, it works as Kate herself:
`kateOnCallPrompt` in `packages/personas/src/text.ts`, which shares her character with the chat's
`kateTextPrompt`, then the contract of the chat. The snapshot must still hold a valid operator
projection, or the Brain opens no thread.

Who asked for a piece of work, and as which persona she answers, is settled when they ask and goes
with the request (`AskedBy`). Nothing reads it from the session later, because a call can be over, or
another one on the line, before the thread begins. So work for a caller who has hung up never gets the
owner's Kate, and a last request on an unlocked line keeps the language of that line, also after a
restart. A caller's thread never holds the projection of a private persona.

`ContextSnapshot` is a separate, bounded, tagged background plane appended only after the effective
live instructions. It never becomes part of a persona package or operator prompt.

OpenAI call creation uses the snapshotted effective live prompt and OpenAI voice. Every OpenCode `promptAsync` path—initial
delegation, active steer, and coordinator report—uses the snapshotted effective operator prompt as
its `system` value. OpenCode session metadata records persona ID, revision, and prompt hash; a binding
whose metadata conflicts with the ledger snapshot fails closed.

## Unified spoken execution

The OpenAI runtime presents one assistant in speech. It never says `backend`, `operator`, `handoff`,
`delegation`, tool names, or other implementation seams, even though the UI continues to label the
authoritative work surface **Operator**.

Execution turns use a purpose-tagged two-stage protocol rather than a canned phrase:

1. Server VAD commits the turn with automatic response creation disabled.
2. A silent `turn_classification` response chooses direct conversation, new execution, active-task
   steering, or explicit cancellation.
3. Direct conversation uses `direct_answer` with no execution acknowledgement.
4. Execution first creates an out-of-band, audio-only `execution_acknowledgement` response with tools
   disabled. It must contain one request-specific six-to-ten-word clause in the active persona.
5. Dispatch is admitted only after the acknowledgement has non-empty audio, the response completes,
   and local playback emits both started and stopped events.
6. A separate text-only `execution_dispatch` response exposes and forces only the intended function
   and may not add another spoken preamble.

Empty, failed, cancelled, stale, or unplayed acknowledgements fail closed with no dispatch. A
definitively failed or unsent dispatch releases the turn for retry. Once a function call may have
crossed the provider boundary, the turn remains fenced until durable `TaskAccepted`; an unrelated
terminal task cannot release it.

Later spoken progress is not operator-authored dialogue. The daemon exposes only bounded,
content-free, current-epoch task state. The live persona may render one brief natural update from a
contiguous admitted cursor range; duplicates, gaps, replay, stale epochs, and cross-session state are
silent. Terminal speech is derived from the authoritative result and must preserve changed artifact
names, verification status, failures, and skipped checks without embellishment.

## Current acceptance boundary

Deterministic tests cover package validation and revision conflicts, migrations and immutable
snapshots, provider payload separation, OpenCode prompt binding, acknowledgement/playback/dispatch
ordering, dispatch ambiguity, progress deduplication and replay gaps, Reset/end/cancellation fences,
and cross-session isolation.

The Electron 42.3.0 desktop coding acceptance has also passed through real synthesized speech,
Realtime VAD/WebRTC, local acknowledgement playback, one authoritative task and approval, artifact
change, targeted test, terminal speech, and cleanup without spoken architecture leakage. A separate
casual fixture passed with no acknowledgement or delegation. Android's revised emulator microphone
gate is implemented but not yet a confirmed live pass; see
[Foreground Android OpenAI voice acceptance](../testing/android-openai-voice.md#emulator-microphone-behavior-and-proof-boundary).
