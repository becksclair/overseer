# Desktop session library acceptance

The desktop session library is a lifecycle control surface over the existing SQLite/OpenCode authority. It does not own a second history store and it never hides a session locally while its bound OpenCode history still exists.

## User contract

- `New session` prepares a fresh voice-session identity; starting it creates a distinct OpenCode thread.
- A saved session is resumed only by explicit selection. Resume uses that session's recorded provider and own replay cursor, independently of the provider default for new sessions, and never silently creates a replacement.
- Selecting an existing session for a fresh resume replays its durable finalized dialogue and task lifecycle. Reset boundaries remain visible while pre-Reset history stays auditable.
- Reset requires confirmation and rotates only the selected idle session to a verified empty thread generation.
- Delete and Delete all show the backend-plus-local scope before confirmation. Failed or indeterminate deletion remains visible and retryable; success is shown only after backend absence and local finalization.
- Durable outstanding work disables Reset, Delete, and Delete all. Ledger checks still fence races after the catalog is rendered.

The catalog and UI expose no OpenCode thread ID, raw provider frame, transcript preview, credential, raw tool payload, or backend error detail. Session labels use bounded lifecycle metadata only.

## Verification

Run the deterministic contracts from the repository root:

```sh
bun test apps/desktop/src/session-library.test.ts packages/protocol/src/index.test.ts apps/control/src/ledger.test.ts apps/control/src/service.test.ts apps/control/src/runtime.test.ts apps/control/src/runtime-tasks.test.ts apps/control/src/runtime-quiet-prep.test.ts
```

The former KDE gate (removed with the KDE client) resolved and validated only the invoking user's active graphical session. It builds fresh Electron artifacts, uses a temporary SQLite ledger and deterministic fake OpenCode manager, drives the real sandboxed renderer through the Electron DevTools protocol, and proves:

1. A and B receive distinct session/thread identities.
2. Runtime restart preserves exact A resume and its history.
3. Reset A advances to generation 2 with a new empty thread while retaining the old audit boundary.
4. B deletion can fail visibly, remain recoverable, then delete both backend and local state on retry.
5. Durable active work visibly disables Reset, Delete, and Delete all.
6. Session cards and the native confirmation dialog retain keyboard focus.
7. Electron, sockets, temporary database, and temporary directory are removed before success.

The harness is provider-free: it uses no OpenAI/Gemini credential, media device, OpenCode server, notification, deployment, or system-policy mutation.

On macOS, `mise run desktop:qa` launches Electron and a loopback control service in the worktree’s sky-box guest. The fixture seeds a temporary SQLite session with that run’s ID. The smoke opens history, selects the matching card with the keyboard, and saves the focused view, a WebM recording and the selection receipt. For a manual take, `sky-box up` leaves the same fixture open for the guest specialist.
