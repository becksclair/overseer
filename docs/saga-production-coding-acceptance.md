# Saga production coding acceptance

This explicit live lane builds and stages the standalone desktop app, launches that packaged app in production mode against the canonical Saga Overseer endpoint, and dispatches one daemon-owned fixed coding fixture through the normal voice-to-OpenCode authority path.

It is intentionally not part of normal local or CI tests. The command fails before network access unless all three inputs are present:

```bash
OVERSEER_SAGA_PRODUCTION_CODING_ACCEPTANCE=I_UNDERSTAND_THIS_RUNS_ONE_LIVE_CODING_TASK_AND_DELETES_ITS_SAGA_SESSION \
OVERSEER_CONTROL_TOKEN="<protected Saga control token>" \
EWC_NATIVE_ARTIFACT="/absolute/path/to/the/pinned-electron-42.3-artifact.node" \
bun run scripts/run-saga-production-coding-acceptance.ts
```

`OVERSEER_CONTROL_URL` must be unset. The runner never discovers, copies, logs, or persists the Saga token. It creates a single opaque daemon lease whose path, files, instruction, voice session ID, and OpenCode session ID are not caller inputs.

Cleanup uses the ordinary authenticated single-session lifecycle: exact preview, confirmation token, `HistoryDeleteSession`, bounded retry of that deletion operation if needed, and catalog absence verification. Only then does it release the lease so the daemon removes and verifies absence of its recorded fixture. The runner never enumerates or broadly deletes OpenCode or Overseer sessions.

The sanitized result reports only boolean proof and deletion retry count. It omits credentials, paths, run IDs, voice IDs, and OpenCode IDs.
