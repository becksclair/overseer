# OpenCode ambiguous-dispatch reconciliation — 2026-07-28

## Conclusion

OpenCode 1.18.7 provides an authoritative, exact-message lookup for prompt admission, but not a complete ambiguous-dispatch reconciliation contract.

The prompt API accepts a caller-supplied `messageID`, and `GET /session/:sessionID/message/:messageID` returns that exact persisted message. A matching user message therefore proves that the prompt was admitted. The inverse is not authoritative: `prompt_async` forks processing before returning `204`, so an immediate or transient `404` can precede message persistence. The documented surface also provides no idempotency guarantee for replaying a duplicate `messageID` and no equivalent caller correlation key for abort, permission reply, or question reply.

Production behavior was not changed by this spike.

Decision: the missing upstream contract is deferred and not fixed. Overseer continues to classify unproven non-admission as `indeterminate`; automatic replay remains disabled and fail-closed.

## Pinned evidence

The repository originally pinned the evidence below to `1.18.7`; the current exact SDK and service
compatibility gate is `1.18.10`. The caller-message reconciliation policy remains conservative
unless a newer service contract supplies a stronger receipt or settled-absence guarantee.

- The generated 1.18.7 SDK accepts `messageID` in `session.promptAsync` and sends it in the request body: [SDK source](https://github.com/anomalyco/opencode/blob/02981844b88aed33f06f1527da6c58d137975069/packages/sdk/js/src/v2/gen/sdk.gen.ts#L4090-L4139).
- The same SDK exposes an exact `session.message(sessionID, messageID)` GET: [SDK source](https://github.com/anomalyco/opencode/blob/02981844b88aed33f06f1527da6c58d137975069/packages/sdk/js/src/v2/gen/sdk.gen.ts#L3835-L3866).
- The 1.18.7 server schema requires OpenCode message IDs to start with `msg`: [server schema](https://github.com/anomalyco/opencode/blob/02981844b88aed33f06f1527da6c58d137975069/packages/opencode/src/session/schema.ts#L10-L14).
- `PromptInput` carries the optional caller-supplied message ID, and prompt creation persists the resulting user message before entering the model loop: [prompt schema](https://github.com/anomalyco/opencode/blob/02981844b88aed33f06f1527da6c58d137975069/packages/opencode/src/session/prompt.ts#L1499-L1504), [prompt persistence](https://github.com/anomalyco/opencode/blob/02981844b88aed33f06f1527da6c58d137975069/packages/opencode/src/session/prompt.ts#L1046-L1058).
- The exact-message handler reads by `(sessionID, messageID)` and maps missing storage to `404`: [message handler](https://github.com/anomalyco/opencode/blob/02981844b88aed33f06f1527da6c58d137975069/packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts#L147-L152).
- `prompt_async` forks the prompt effect and then returns no content; it does not wait for user-message persistence: [async handler](https://github.com/anomalyco/opencode/blob/02981844b88aed33f06f1527da6c58d137975069/packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts#L311-L328).
- The public server documentation lists the same async prompt and exact-message endpoints: [OpenCode server API](https://opencode.ai/docs/server/).

`packages/opencode-operator/src/reconciliation-spike.test.ts` executes the pinned SDK against a mock HTTP boundary. It proves the outgoing caller-owned `messageID`, exact lookup path, successful correlated response, decoded `404`, and the outcome model below without changing the adapter.

## Exact outcome model

| Action / lookup observation                                                               | Result                                             | Retry allowed?   | Basis                                                                                        |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------- |
| Prompt; exact message exists and session, ID, role, agent, model, variant, and text match | `accepted`, with the persisted OpenCode message ID | No replay needed | Exact correlated server record proves admission                                              |
| Prompt; exact ID exists but any expected field conflicts                                  | `indeterminate`                                    | No               | Correlation collision or contract drift; accepting or replaying could target the wrong work  |
| Prompt; exact lookup returns `404`                                                        | `indeterminate`                                    | No               | The forked async handler may not have persisted the message yet                              |
| Prompt; lookup returns `400`, transport failure, timeout, or undecodable response         | `indeterminate`                                    | No               | No authoritative record was obtained                                                         |
| Abort, permission reply, or question reply; dispatch response is ambiguous                | `indeterminate`                                    | No               | OpenCode 1.18.7 exposes no caller-owned dispatch key plus receipt lookup for these mutations |

The lookup is therefore authoritative only for confirming a correlated prompt that is present. Positive prompt reconciliation is supported by the documented API. Negative reconciliation is not: absence cannot prove non-admission, convert the outcome into rejection, or make replay safe.

## Deferred boundary — not fixed

The current adapter receives only Overseer's `commandId`; it neither sends an OpenCode-valid message ID nor defines a stable mapping from the command ID to one. Its `reconcile(commandId)` method also receives no expected action payload and consults only a process-local bounded map. After process loss, cache eviction, or an ambiguous first request, it therefore has neither a provider correlation key to query nor a durable payload fingerprint with which to reject a conflicting record.

The API evidence establishes how a future positive-only implementation could correlate a persisted prompt: an adapter-owned, session-scoped, collision-safe mapping from the durable command ID to an OpenCode-valid `msg_*` ID, submission through `promptAsync.messageID`, and a recoverable expected-prompt fingerprint. None of that production behavior is implemented or recommended for implementation by this decision record.

The remaining requirement for complete reconciliation is upstream: OpenCode must expose an authoritative idempotency/command-receipt contract plus settled-absence semantics. An equivalent correlated receipt surface is also required for abort, permission reply, and question reply. Without it, negative/non-admission outcomes remain unprovable and automatic replay remains unsafe.

Bex explicitly chose not to pursue that OpenCode upstream feature now. Its status is **deferred / not fixed**, with no implementation follow-up implied by this spike.

## Documentation reconciliation

The existing architecture remains correct and needs no edit. `docs/architecture/operator-control-runtime.md` says interrupted dispatch becomes `indeterminate`, is never retried automatically, and defers richer provider reconciliation until authoritative command-ID lookup is proven. This spike proves only one-sided positive prompt lookup by provider message ID; it does not prove command-ID lookup, settled absence, replay idempotency, or correlated control-action receipts. The README and testing notes make no stronger reconciliation claim. The fail-closed behavior remains the intended product state while the upstream requirement is deferred.

## Validation

The OpenCode adapter and this spike have since been removed from the workspace. To rerun the deterministic spike and the adapter suite together, check out `28f634f879697dd26ae2dac90243b56abec668a4`, a revision that still contains both test files:

```sh
bun test packages/opencode-operator/src/reconciliation-spike.test.ts packages/opencode-operator/src/index.test.ts
```
