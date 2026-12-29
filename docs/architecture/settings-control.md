# Settings control plane

## Implemented boundary

`overseerd` is the only settings authority. It validates and persists one versioned default document plus one complete settings snapshot for every voice session. Desktop and Android render the daemon's capability response and parse responses with the shared protocol schemas; neither client keeps a private model or value allowlist.

The current settings document is:

- `persona_id`: one ID from the daemon-advertised persona catalog;
- OpenAI Realtime provider and model;
- OpenCode operator thinking effort: `none`, `low`, `medium`, `high`, `xhigh`, or `max`.

The selectable realtime models are `gpt-realtime-2.1` and `gpt-realtime-2.1-mini`. Persisted pre-settings sessions migrate with readable `gpt-realtime` snapshots, but that legacy model cannot be selected for new defaults. The strict allowlist is deliberate: the provider models endpoint proves account availability but does not publish the per-model audio capability metadata needed to validate arbitrary identifiers.

The current persona catalog exposes Base and Sky revision 3. Sky is the default for newly created
sessions. The persona selector changes only the global template; there is no mid-session selector.
Session catalogs show the bound persona summary but cannot change it. Complete prompt and voice
snapshots, compatibility migration, and provider/operator separation are specified in
[persona-packages.md](persona-packages.md).

The provider contract was rechecked on 2026-07-28 against OpenAI's [Realtime client events](https://developers.openai.com/api/reference/resources/realtime/client-events), [Realtime VAD guide](https://developers.openai.com/api/docs/guides/realtime-vad), [Realtime server events](https://developers.openai.com/api/reference/resources/realtime/server-events), and the model pages for [GPT Realtime 2.1](https://developers.openai.com/api/docs/models/gpt-realtime-2.1) and [GPT Realtime 2.1 mini](https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini). These are observed provider facts adapted to Overseer's existing ownership boundaries, not a copied external architecture.

## Scope and precedence

Daemon defaults are a template for future voice sessions. Creating a session validates the current defaults and stores the complete snapshot in the same SQLite transaction as the new session and its exclusive OpenCode binding. Later default changes never mutate that snapshot. The models and efforts of the Brain and of typed chat are the settings that are read again later, as described below.

Each stored document has a schema version and monotonically increasing revision. PATCH requests carry the expected revision and the complete resulting document; stale writers receive `revision_conflict` plus the current record. Arbitrary provider/model/effort identifiers and unknown fields are rejected rather than ignored or coerced.

Application semantics are fixed:

- persona package, provider voices, realtime model, and operator effort are pinned when a new session and OpenCode thread are created;
- a Brain model that the owner has saved in the defaults takes over the work thread of each session in their conversation, with the effort saved for it: at once if a device is going on in the session, or before its next request or call. A thread that a task, worker, phone errand or call still needs keeps its model until a later request. A result that a call may not have heard does not hold it, since that stays on record for the session. An app that stays connected gets its results as before, in terms of the thread that it was told of. Sessions of the phone line, sessions that ever carried a call with somebody else and public personas never change. Defaults that name no model, or one that cannot run, change nothing;
- the owner's own conversation takes the Brain effort from the current defaults at the first prompt of each task, and a running task keeps it. Typed chat has its own model and effort in the defaults (`chatModel` and `chatEffort:<model>` in `operator.options`), which a request takes when it begins. Until the owner saves one, `OVERSEER_CHAT_MODEL` and `OVERSEER_CHAT_EFFORT` hold. A chat thread changes model as the work thread does, and only its own approvals, helpers and phone errands hold it back. A session on another Brain model than the defaults, a call on the phone line and a session of anyone else keep the effort in their snapshot;
- `GET /v1/settings/capabilities` lists what the chat can run, which accounts are missing and the model in use when asked with `chatChoices=1`. Older apps do not ask, since they refuse fields they do not know;
- `/v1/settings/defaults` gives and takes every option with `chatChoices=1`. Without it, the app is one from before the chat had its own choice, which refuses settings with more than 16 options. It gets the defaults without those of the chat, and if that is still too much, without the effort and speed of some Brain models that are not in use. What it saves changes only what it was shown, and the options left out stay as they are;
- explicit resume uses the exact recorded session snapshot and binding;
- no setting changes on an active call. The GPT-Live voice model decides turn-taking itself and a Live session takes no noise-reduction, turn-detection or transcription setting, so the Realtime-era `audio.input.noise_reduction` and `audio.input.turn_detection` settings were removed; ledger schema 27 strips them from stored defaults and session snapshots.

No setting is model-visible prompt content. Credentials, configuration content, and provider frames are not logged.

## Client behavior

The desktop exposes the defaults and shows their revision, conflict, and error state. Every select is presented through the shared Radix/shadcn-style control while retaining the existing native value/event bridge. The same settings surface includes a **Manage devices** row that opens the separate admin device panel; device enrollment/revocation does not become part of the versioned voice-settings document. The control token stays in Electron's main process; the sandboxed renderer receives only parsed settings and device-management responses.

The foreground Android client exposes the same four default controls from the shared capability contract over its authenticated Tailnet HTTPS connection. Its native bridge injects the Keystore-protected per-device credential without returning it to WebView JavaScript, parses structured daemon responses, and restricts commands to typed allowlisted operations. The same authenticated native boundary owns the control WebSocket and OpenAI signaling while the WebView owns foreground WebRTC media and the rendered controls.

## Acceptance evidence

Deterministic coverage proves schema rejection, SQLite migration, atomic snapshot creation, optimistic concurrency, exact model mapping, and all operator effort values.

The retained 2026-07-28 live run additionally proved:

1. desktop defaults round-tripped `gpt-realtime-2.1-mini`, `xhigh`, `far_field`, and semantic VAD/high;
2. a real OpenAI call acknowledged semantic VAD/far-field and then server VAD `0.65`/near-field, advancing applied revisions exactly once each;
3. a fresh session used the selected mini model snapshot and created its exclusive OpenCode thread with the selected `xhigh` effort;
4. the plugged Android debug client loaded the identical capabilities and round-tripped `gpt-realtime-2.1`, `medium`, near-field, and server VAD `0.6` through its UI;
5. the Keystore credential, ADB forwards, temporary daemon/database/media/profile state, and both disposable OpenCode sessions were removed.

The desktop driver for that run was the in-app voice harness, since removed with the Realtime audio settings it exercised. Production Android settings are covered by the foreground Android hardware lane described in `docs/testing/android-openai-voice.md`.

## Deferred scope

This slice does not implement provider-generic settings, arbitrary model discovery, model changes on an existing session, active operator-effort changes, settings profiles, late-outcome consumption, or worker orchestration. Any addition must pass the architecture traceability and per-slice review/reconciliation rules already recorded in the project plan.
