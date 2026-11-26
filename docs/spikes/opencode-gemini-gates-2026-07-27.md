# OpenCode/Gemini gate results — 2026-07-27

## OpenCode 1.18.7

The real service at the configured tailnet endpoint returned `healthy: true` and version `1.18.7`. After an explicit `systemctl --user restart opencode-web.service`, `spikes/opencode-restart-observe.ts` passed:

- the persisted operator session ID still resolved;
- the session list remained at one session (no accidental thread creation);
- the session model remained `openai/gpt-5.6-terra-fast`, variant `medium`.

The earlier control spike (`spikes/opencode-control.ts`) passed permission rejection, one-time approval, and cancellation on the same service. The operator contract spike also passed stable reattachment, event subscription, and readiness response before this restart. A post-restart prompt rerun was stopped after the SDK request exceeded the local time budget while the service was under concurrent load; this is not recorded as a pass or failure of the provider contract.

Priority tier passed: OpenCode accepted and used `openai/gpt-5.6-terra-fast`, variant `medium`. The `-fast` model identity is the required evidence; no separate service-tier telemetry is expected.

## Gemini Live

The Gemini Live contract spike (since removed) passed against the live API with an ephemeral token, constrained setup, declared tool call, correlated tool response, five audio chunks, output transcript, turn completion, and a resumable session update. The provider turn assembler test passed for out-of-order input/output/server events. This historical gate established that `serverComplete` alone was not a safe whole-turn boundary because independently delivered transcript frames could arrive afterward. The implemented desktop host now owns release and waits for `turnComplete`, required generation/interruption state, and a restartable 500 ms quiet interval; see the current contract in `docs/architecture/phase-2-foundation.md`.

The current evidence does not prove continuous physical microphone capture, GoAway-triggered reconnection, or a deliberately non-resumable boundary. Those require the provider integration harness and audio lifecycle work.

No credentials, ephemeral tokens, or raw provider transcripts are recorded here.

## Gate behavior

Live provider spikes return a non-zero exit status when a required provider is unavailable or a live assertion fails; a printed diagnostic is not a successful gate. The OpenCode contract spike has a 30-second hard deadline so an SDK prompt stall fails boundedly rather than hanging the validation run.
