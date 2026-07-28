# Gemini reconnect adapter proof — 2026-07-28

## Result

The bounded provider adapter now admits reconnect only from the newest provider-advertised resumable checkpoint. It fails closed before any resumption update, after a non-resumable update, and on malformed or ambiguous updates. A `GoAway` message is treated only as a reconnect trigger; it does not make an otherwise unsafe state resumable.

This is a deterministic adapter proof with a disposable in-memory event sequence. It does not call the Gemini service, retain credentials, or claim live GoAway timing, physical microphone continuity, or lossless replay of audio sent after the latest checkpoint.

## Provider contract evidence

- Google's [Live API session-management guide](https://ai.google.dev/gemini-api/docs/live-api/session-management) says session resumption must be enabled in setup, the latest resumption token is passed as `SessionResumptionConfig.handle` on the next connection, tokens remain valid for two hours after session termination, and `GoAway.timeLeft` is advance notice of an upcoming disconnect. The page was last updated 2026-06-01 UTC when checked.
- Google's [Live WebSocket reference](https://ai.google.dev/api/live) says `newHandle` is empty when `resumable` is false and explicitly warns that resuming from an older token while the model is generating or executing function calls can lose data.
- The official `@google/genai` 2.13.0 source documentation for [`LiveServerSessionResumptionUpdate`](https://googleapis.github.io/js-genai/release_docs/interfaces/types.LiveServerSessionResumptionUpdate.html) defines `resumable`, `newHandle`, and the optional transparent-reconnect `lastConsumedClientMessageIndex`. Its [`SessionResumptionConfig`](https://googleapis.github.io/js-genai/release_docs/interfaces/types.SessionResumptionConfig.html) documents that transparent reconnect also requires client-message indexing; the update documentation says callers must buffer and replay messages sent after the acknowledged index to avoid losing partial realtime audio/video.

## Safe versus fail-closed states

| Latest observed provider state                                                     | Adapter result                           | Basis                                                                                        |
| ---------------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------- |
| `resumable: true` with a non-empty `newHandle`                                     | Resume from exactly that handle          | Provider explicitly advertises that checkpoint as resumable.                                 |
| A newer resumable update replaces an older one                                     | Resume only from the newer handle        | The guide directs clients to retain the latest token.                                        |
| No resumption update yet                                                           | Fail closed                              | There is no provider-issued checkpoint to restore.                                           |
| `resumable: false`, including during generation or tool execution                  | Fail closed and discard any older handle | Google warns that using an earlier token in this state loses data.                           |
| `resumable: true` without a non-empty handle, or an update without a boolean state | Fail closed                              | The update is insufficient or malformed; inventing a handle would start a different session. |
| `GoAway` in any fail-closed state                                                  | Remain fail closed                       | GoAway supplies timing only, not a resumability override.                                    |

“Safe” here means safe to restore the provider-advertised conversation checkpoint. It does not mean seamless realtime-input continuity. That stronger guarantee needs transparent mode plus indexed buffering/replay in the future provider transport integration. If that transport contract requires shared runtime or protocol changes, this slice must stop at the adapter boundary rather than widening scope.

## Disposable proof

`bun test packages/provider-gemini/src/session-resumption.test.ts` exercises:

1. connection loss before a checkpoint;
2. replacement of an older handle by the newest resumable handle;
3. invalidation of an old handle at a provider-declared non-resumable boundary;
4. malformed and ambiguous update rejection;
5. recovery only after a later fresh resumable checkpoint.

The package test and typecheck are the focused acceptance gates. The earlier live contract spike remains evidence only for receipt of a resumable update; it still does not prove an actual live GoAway/reconnect cycle.
