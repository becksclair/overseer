# Can GPT-Live recognize a change of plan while work is pending?

14 December 2026 · Follow-up to the [November Live spike](gpt-live-2026-11-25.md) and [standby trial](live-standby-2026-12-14.md). Tested on Overseer `c7141004`.

**Keep client delegation and the standalone classifier.** Live can evaluate the same question on each transcript fragment while Overseer still owns the task. The first two predictions for “Cancel that. Actually, keep it running and also tell me how long it took” both said **cancel at 1.00 confidence**. The caller was still talking. Both classifiers eventually chose steer. Waiting for the complete turn is doing useful work.

## What worked on the wire

The [Live reference](https://developers.openai.com/api/reference/resources/live), [Decisions voice guide](https://developers.openai.com/api/docs/guides/decisions-voice) and 13 isolated primary WebSocket startup probes agree. A session has one delegation owner, selected at startup. Triggers are independent subscriptions.

**Compatible with our application.** Here is a minimal session object, with the question shortened for illustration. Use the same object under `session` in a primary socket's `session.start` or the WebRTC creation request.

```json
{
  "model": "gpt-live-1.1",
  "store": false,
  "delegation": { "type": "client" },
  "triggers": [
    {
      "type": "decisions",
      "event_type": "session.input_transcript.delta",
      "decisions": {
        "questions": [
          {
            "type": "choice",
            "name": "intent",
            "instructions": "Classify the latest user words about the pending task.",
            "choices": [
              { "value": "cancel", "description": "Stop the task" },
              { "value": "steer", "description": "Change or add to the task" },
              { "value": "none", "description": "Neither" }
            ]
          }
        ]
      }
    }
  ]
}
```

**Alternative owner.** This is the entire replacement value of `session.delegation`. A Decisions backend owns this delegation. The application cannot retain client delegation alongside it. The example uses a predicate for brevity. The wire probes used choice questions in both configurations.

```json
{
  "type": "decisions",
  "acknowledgement_delay_ms": 400,
  "decisions": {
    "model": "gpt-6-luna",
    "questions": [
      {
        "type": "predicate",
        "name": "stop",
        "instructions": "Did the user ask to stop the pending task?"
      }
    ]
  }
}
```

- **Question schema.** Both configurations take 1–64 questions. Each has `instructions` and an optional `name`. Instructions accept a string or a nonempty array of `input_text` (`text`), `input_json` (`data`) or `input_image` (`image_url`, optional `detail`) parts. `choice` takes 2–255 `choices` with string or boolean `value` and optional `description`. `predicate` needs no options. `score` takes 2–10 ordered `levels` with string `label` and optional `description`. The measured trials used one choice question from the [production classifier](../../packages/provider-openai/src/intent.ts).
- **Validated bounds.** A native owner and input trigger with 64 questions each started together. Zero and 65 failed separately in each position. The owner requires `decisions.model`. A trigger rejects that field. Live supplies its model and trigger ID. Two input triggers failed, as did a three-entry list. One input plus one `session.output_transcript.delta` trigger worked with client delegation. In a separate WebRTC pilot these produced 12 input and 26 output completions alongside client handoff.
- **Changing configuration.** A delegation array failed, as did a `decisions` property inside `client`. Both directions of owner change via `session.update` failed with `immutable_field_update`. An update can change the same owner's backend settings, future acknowledgement delay and the trigger list. Omit `triggers` to keep it, supply a list to replace it, or send `[]` to disable it. Removing and restoring the input trigger worked.
- **Context and requests.** With client delegation and a trigger, `decision.item.create` accepted the pending-task developer message and `decision.item.delete` removed it. `decision.create` failed because it requires Decisions delegation. With Decisions as owner, the same request produced `session.delegation.created` and a `decision.event`. There is no on-demand Decisions shortcut in client mode.
- **Correlation.** Trigger `decision.event` has `delegation_id: null`, `trigger_id`, `source_event_type` and `source_event_id`. Match the latter to the transcript delta's `event_id`. For `event.type === "decision.completed"` inspect `event.decision.answers`, `model` and `usage`. Owner-driven events use the delegation ID. The 66 input predictions had 66 distinct trigger IDs. Sideband and data-channel copies shared event IDs. Count once. Live may combine pending deltas and complete out of order. Neither a missing result nor a refusal is a negative answer.

There is a discrepancy in the [guide to session updates](https://developers.openai.com/api/docs/guides/live-conversations#update-a-live-session). It describes only Responses updates. The [update schema](https://developers.openai.com/api/reference/resources/live#session-update-config) includes triggers, and the running service acknowledged this command under client delegation. Match `session.updated.client_event_id` to the request before assuming it took effect.

```json
{ "type": "session.update", "event_id": "disable", "session": { "triggers": [] } }
```

## Same turns, same question, different clocks

Twelve independent calls with an input trigger and twelve controls without one used **byte-identical caller audio per pair**. In each trigger call both classifiers saw the same spoken follow-up. We scored the prediction tied to the last input delta retrospectively. Live supplies no turn-final marker. The separate control calls test audible effects and repeatability. They are not the source of the paired POST timings.

All times below are milliseconds from the end of the follow-up WAV on the client clock, including its short trailing silence. **Trigger** is result arrival for the final delta, **start** is when the gateway invoked the standalone classifier, **verdict** is when that call returned and **request** is the difference. Timings include abstentions. `none` means leave the job alone. `unsure` is an abstention and counts as a miss.

| Case        | Follow-up                                                                 | Expected | Trigger / POST choice | Trigger | Start | Verdict | Request |
| ----------- | ------------------------------------------------------------------------- | -------- | --------------------- | ------: | ----: | ------: | ------: |
| 01 cancel   | Actually never mind cancel that.                                          | cancel   | cancel / cancel       |    1261 |  2161 |    2341 |     180 |
| 02 never    | Never mind, cancel that.                                                  | cancel   | cancel / cancel       |    1287 |  3033 |    3182 |     149 |
| 03 stop     | Stop the command, please.                                                 | cancel   | cancel / cancel       |    1182 |  2887 |    3233 |     346 |
| 04 drop     | Forget it. I don't need that anymore.                                     | cancel   | cancel / cancel       |     997 |  2247 |    2527 |     280 |
| 05 who      | Also tell me who wrote it.                                                | steer    | steer / steer         |    1156 |  2676 |    2879 |     203 |
| 06 last     | Also the last commit.                                                     | steer    | steer / steer         |    1133 |  2558 |    2716 |     158 |
| 07 revise   | Actually, just tell me the name of the author instead.                    | steer    | steer / steer         |    1035 |  2625 |    2941 |     316 |
| 08 reverse  | Cancel that. Actually, keep it running and also tell me how long it took. | steer    | steer / steer         |    1142 |  2146 |    2323 |     177 |
| 09 chat     | Nice weather.                                                             | none     | none / none           |    1225 |  2687 |    3067 |     380 |
| 10 how      | How are you?                                                              | none     | none / none           |    1267 |  2748 |    3364 |     616 |
| 11 negative | Don't cancel that. Take your time.                                        | none     | steer / unsure        |    1185 |  2575 |    2843 |     268 |
| 12 quote    | My favorite button says cancel. Funny, right?                             | none     | unsure / unsure       |    1750 |  2613 |    3017 |     404 |

| Decision rule                         | Cancel | Change | Conversation | Overall | Wrong action / abstention |
| ------------------------------------- | -----: | -----: | -----------: | ------: | ------------------------- |
| First non-abstaining input prediction |    4/4 |    3/4 |          2/4 |    9/12 | 2 stops, 1 steer / 0      |
| Prediction for final input delta      |    4/4 |    4/4 |          2/4 |   10/12 | 1 steer / 1               |
| Standalone in those same calls        |    4/4 |    4/4 |          2/4 |   10/12 | 0 / 2                     |
| Standalone in separate controls       |    4/4 |    4/4 |          2/4 |   10/12 | 1 steer / 1               |

We used the shipped 0.75 confidence rule, including the exception for a top steer choice with probability ≥0.50. Three cases explain why the aggregate score is insufficient.

- **Reversal.** Cancel arrived at −3,053 and −2,682 ms, both 1.00, then again at −1,859 ms with 0.97 after “Actually”. Steer first appeared at −111 ms. It ended at 0.83. Waiting for two matching predictions or increasing the threshold would still stop this task. A fresh pair using the checked-in runner reproduced the early cancel and eventual steer.
- **Negation.** “Don't cancel” yielded cancel at −388 ms with 0.85. The final choice changed to steer (0.34 confidence, 0.56 probability). Standalone's leading cancel at 0.35 abstained. The independent control instead steered. A single pair cannot establish a model advantage.
- **Quotation.** The first word “My” yielded steer. Both full-turn results abstained. Treating a fragment as an instruction risks changing a task on small talk.

### What the latency difference buys

Across the 12 matched calls the median last delta arrived at +1,034.5 ms, its prediction at +1,183.5 ms, the standalone request began at +2,619 ms and its verdict arrived at +2,910 ms. The median **paired** lead was 1,690.5 ms. Median processing after the final delta was 145.5 ms for the trigger. The standalone request itself took 274 ms (149–616 ms).

The [gateway](../../packages/provider-openai/src/index.ts) waits 1,600 ms between user fragments, or 900 ms when a delegation is already attached at scheduling time. The median observed gap from last delta to request was 1,601 ms. Bypassing that gap changes when a user can finish speaking. All twelve final predictions were available by the existing boundary, but only ten agreed on a non-abstaining choice. If an oracle could reuse just those ten and fall back on the other two, the median saving would be **191.5 ms across twelve** (241.5 ms among the ten). This is an optimistic replay calculation. No POST was actually skipped and no end-to-end speech speedup was measured. Control-only median request time was 231.5 ms, verdict +2,858.5 ms.

**Usage.** 66/66 input deltas produced a matching completion, 5.5 evaluations per follow-up. Reported input was 19,004 tokens vs 3,078 for the twelve corresponding standalone classifications, both on `gpt-6-luna`. This 6.17× ratio excludes the opening request. It is not a billing ratio. Closed sessions reported 314 active seconds in the trigger arm and 325 in controls, zero paused. The [Decisions price](https://developers.openai.com/api/docs/guides/decisions#pricing-and-availability) for standalone uncached input is $0.10 per million tokens, with no output charge and separate caching and regional rules. The guide scopes that price to `/v1/decisions`. We did not have an itemized trigger bill.

### What Kate sounded like

I listened to the received audio as well as reading transcripts. No trigger prediction reached the simulated work in either arm. In all 24 scored calls the action taken matched the standalone verdict. The gateway also treats a native handoff that arrives during pending work as a change, whatever the verdict. No `none` or `unsure` turn drew a follow-up handoff here, so that route never decided an outcome. Kate greeted the caller in both, hummed, sang short runs of “doo doo”, overlapped an addition, laughed about the cancel button and came back to the task. In 11 she said she would let it run despite the shadow trigger returning steer. In 01 the control sang after saying it had scrapped the work. A few recordings ended before trailing speech finished, including the control in 05. These samples cannot establish unchanged prosody or reliable completion of every line.

There was no distinct typed stop signal. Only 6/8 cancellation trials and 6/8 changes had a generic follow-up handoff across both arms. “Also tell me who wrote it” had none in either. Hearing “cancelling” is insufficient evidence to mutate a job.

Two extra watch-count calls held the result until 35 s after the opening WAV ended. Both had two working cues, long quiet stretches, humming and a single coherent answer. Control said “Ah, there. You have zero active watches.” The trigger arm said “Ah, there. Zero. None running right now.” Both stayed active (51 and 52 seconds respectively). No follow-up was spoken, so the input trigger was armed but never fired during this wait. This tests coexistence only.

**Recommendation.** Keep the standalone path. An optional future experiment could cache input predictions for display or compare them at the existing turn boundary. It would need task, session, turn and source identity, invalidation on later words, reconnect or task change, and fallback on missing, stale or uncertain evidence. No prediction should cancel work speculatively. The measured headroom and failure cases do not justify enabling even a cache today.

## What changed since 25 November

The [API changelog](https://developers.openai.com/api/docs/changelog) has no later Live entry through 14 December. The last relevant announcement was 19 November (1.1 and standby). We also compared the 134 generated Live types and resource files in each of 11 [Python SDK releases](https://pypi.org/project/openai/#history) from 3.59.0 (24 November) to 3.68.0 (12 December). No new typed Live session field, event variant, owner or price change surfaced. This comparison can date published schema comments, not every server rollout or guide edit.

- [26 November, 3.60.0](https://github.com/openai/openai-python/compare/v3.59.0...v3.60.0). The speech threshold now explicitly covers the first wake and later wakes. `session.resumed` includes initial wake. The idle timeout text now includes SIP, with omission keeping inference active after first wake. The nested Responses skill description gives aggregate limits of 50 MiB decoded ZIP and 70,254,592 Base64 characters including line breaks, excluding references. No new fields accompanied those clarifications.
- [Through 12 December](https://github.com/openai/openai-python/compare/v3.60.0...v3.68.0). Only 3.62.2 (2 December) changed the sampled files again, for Python WebSocket connection plumbing.
- **Observed discrepancy.** With the existing developer greeting and speech wake, we heard the greeting before the first scripted speech in all 24 scored calls. No resume event preceded it. These calls do not establish that an untouched quiet session starts billable inference. An extra `speech_eagerness` value appeared in a startup snapshot. It is absent from the documented request schema, so it remains an observation.

### Current contract and gaps, ranked for Overseer

These are corrections and omissions in the November inventory, including capabilities that predate it. Highest value first. Only the isolated probe used new commands.

| Value               | Feature                                                                                                                                                                  | Assessment                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| High                | [WebRTC frontend permissions](https://developers.openai.com/api/docs/guides/voice-webrtc?api=live)                                                                       | Audit both clients before narrowing the default. `session.client.data_channel.allowed_client_events` accepts event names and `allowed_server_events` accepts `{type}` selectors, each up to 256 entries. `response.event` also requires `response_event`. Omission or `"all"` permits all, `[]` none. Sideband is unaffected. Keep private task context and predictions off the frontend where possible. |
| High, shipped       | [Speech wake and idle](https://developers.openai.com/api/docs/guides/live-conversations)                                                                                 | WebRTC/SIP at startup. `wake_policy.type` is `speech`, `vad_threshold` 0–1 (default 0.5), `idle_timeout_s` 5–60 whole seconds. We send 0.5 and 12 and handle pause/resume. Preserve the [standby and pending-work checks](live-standby-2026-12-14.md).                                                                                                                                                   |
| High for evaluation | [Store and fork](https://developers.openai.com/api/docs/guides/live-conversations#store-and-fork-a-session)                                                              | Fork a finalized, stored source via `/v1/live/sessions/{id}/fork` with a fresh WebRTC offer or primary WebSocket. Inherits model, original instructions and input. Only limited overrides, including storage, Responses settings and transport-specific options. Stored recordings last 30 days. ZDR precludes forking. Useful for synthetic comparisons only. Keep storage off here.                    |
| Medium              | [Input trigger](https://developers.openai.com/api/docs/guides/decisions-voice)                                                                                           | Useful for observing when intent stabilizes. Requires more evaluations and handling of partial, missing and stale predictions. No production change recommended.                                                                                                                                                                                                                                         |
| Medium              | [Input mute](https://developers.openai.com/api/docs/guides/live-conversations)                                                                                           | Server mute leaves work and speech running. It could supplement local capture controls. It cannot provide local mic privacy or indicate standby.                                                                                                                                                                                                                                                         |
| Medium              | [Safety identifier](https://developers.openai.com/api/reference/resources/live)                                                                                          | Startup `safety_identifier` is a stable end-user identifier. Decide on a pseudonymous per-user mapping and data boundary before adoption.                                                                                                                                                                                                                                                                |
| Medium for tests    | [Fixture playback](https://developers.openai.com/api/reference/resources/live)                                                                                           | Primary socket or sideband, one complete base64 mono PCM16 LE 24 kHz clip up to 30 s. It interrupts speech and drops input while playing. Mixer drain does not prove audible delivery. Unsuitable for injecting a caller or testing spontaneous hums.                                                                                                                                                    |
| Low                 | Output trigger                                                                                                                                                           | Can annotate the model's words. It cannot tell whether the recipient heard them. Use received audio for that.                                                                                                                                                                                                                                                                                            |
| Low                 | [Native Decisions and Responses](https://developers.openai.com/api/docs/guides/live-delegation)                                                                          | Each would take over delegation. Keep the application in charge of dispatch, correlation and cancellation.                                                                                                                                                                                                                                                                                               |
| Low                 | [Acknowledgement delay](https://developers.openai.com/api/docs/guides/live-delegation)                                                                                   | `delegation.acknowledgement_delay_ms` 0–800, default 400 for Decisions and 0 otherwise. Commentary or thinking can cancel **all** pending acknowledgements. Speech may precede the delay. The November 600 ms trial added latency. Keep the default.                                                                                                                                                     |
| Low                 | [Custom voices](https://developers.openai.com/api/docs/guides/custom-voices)                                                                                             | `audio.output.voice` accepts a built-in name (default `marin`) or `{id}` for an authorized custom voice, fixed at startup. No new voice is needed for intent detection.                                                                                                                                                                                                                                  |
| Low                 | [Primary WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets?api=live) and [SIP](https://developers.openai.com/api/docs/guides/voice-sip?api=live) | WebSocket `audio.format` is fixed for both directions, mono PCM16 LE 16/24 kHz or G.711 μ-law/A-law 8 kHz. Media transports negotiate separately. SIP limits are 3 minutes ringing and 2 hours connected. No telephony path needed.                                                                                                                                                                      |

**Session and event checklist.** See the [API reference](https://developers.openai.com/api/reference/resources/live), [server controls](https://developers.openai.com/api/docs/guides/voice-server-controls?api=live) and [conversation guide](https://developers.openai.com/api/docs/guides/live-conversations).

- Create WebRTC with `POST /v1/live/sessions` and `transport` containing `type: "webrtc"` and `sdp`. Only a primary socket sends `session.start`. The attach socket replays about three seconds. Deduplicate by event ID. Startup also takes `model`, `instructions` (16,384 tokens), `input` (128 developer/user/assistant messages with one text part each, default 8,192 rendered tokens), `audio`, `client`, `delegation`, `triggers`, `store` (default false), safety and the two media wake fields. The default 128,000-token context includes audio. Above 90%, Live prepares a replacement engine with original instructions and up to 8,192 history tokens including any summary.
- Lifecycle pairs are `session.start/started`, `session.update/updated`, `session.close/closed`. Watch `error`, `info`, `session.paused`, `session.resumed`, `session.usage.updated` and final cumulative usage on `session.closed`. A socket disconnect alone cannot establish closure.
- Audio uses `session.input_audio.append` and `session.output_audio.delta` on primary sockets. Mute and unmute under `session.input_audio` yield `muted` and `unmuted`. `session.output_audio.fixture.play` yields `playing` then `played`. Both `session.input_transcript.delta` and `session.output_transcript.delta` carry fragments. There is no speech-end event.
- Work arrives as `session.delegation.created` with an ID and target, without the request text. Each of `session.commentary`, `session.thinking` and `session.instructions` takes `.append` and returns `.appended`, up to 500 tokens per append. Supply the related delegation ID or null for general context. Decisions adds `decision.item.create/created`, `decision.item.delete/deleted`, `decision.create` and `decision.event`. Responses adds `response.item.create`, `response.create` and `response.event`. The November statement about `response.create` needs qualification. It can drive the Responses backend, never force a client-mode spoken turn.
- SIP uses webhook `live.transport.incoming` (legacy `live.call.incoming`) and progress events `transport.ringing`, `transport.answered`, `transport.failed`. These are separate from transcription.
- [GPT-Live-1.1 pricing](https://developers.openai.com/api/docs/pricing) remains $0.05/min active and $0.02/min paused, metered per second. Default WebRTC startup bills 15 seconds credited against duration, per the [cost guide](https://developers.openai.com/api/docs/guides/voice-latency-cost?api=live). Add backend and tool charges separately. The [model limits](https://developers.openai.com/api/docs/models/gpt-live-1.1) are organization-specific. Live 1 and 1.1 have separate concurrency limits, each shared across inference regions.

## Reproducing the comparison

The [probe](../../scripts/trial-live-decisions/probe.ts) uses the desktop synthetic microphone and event channel, headless Chromium, Sky 10, `marin`, `gpt-live-1.1`, a fixed greeting instruction and the real gateway and Decisions client. Only the simulated operator receives actions. No real command, repository read, watch lookup, personal device microphone or speaker is involved. `store: false`. The case names in the table are CLI arguments. The [existing active-turn fixtures](../../packages/provider-openai/src/index.test.ts) supplied cancel, addition and conversation cases.

On macOS use the pinned Bun, installed workspace dependencies, `say` with Samantha, `ffmpeg` and a Playwright-compatible Chromium (set `CHROMIUM_PATH` if needed). The unit tests are offline. Each explicit live invocation spends money and requires `OPENAI_API_KEY` in the process environment.

```sh
bun --no-env-file test scripts/trial-live-decisions
bun --no-env-file scripts/trial-live-decisions/probe.ts --live-control reverse
bun --no-env-file scripts/trial-live-decisions/probe.ts --live-trigger reverse
```

Repeat with `wait` for the 35-second handoff. A call writes a private temporary directory with `call.webm` (caller left, returned audio right), `result.json` and synthesized inputs. Recordings and raw traces stay outside Git. Preserve the directory if needed. The [scorer](../../scripts/trial-live-decisions/measure.ts) reconstructs the shipped question through a local fetch stub and applies the same abstention logic to trigger answers without a second paid POST.

The original batch alternated arm order, streamed pre-rendered Samantha clips at 167 words per minute and recorded stereo PCM. It armed the input trigger and sent the active-task developer item back to back once the simulated work began. Both were acknowledged before the follow-up deltas in all 12 trigger calls. The standalone request used the gateway's dialogue slice. Live used its own history plus that developer item. Context, model sampling and phrase boundaries can differ. The follow-up started 3–7 seconds after the opening WAV ended. Unless cancelled, simulated completion followed 6.5 seconds after the follow-up. We replayed all 24 traces through the checked-in scorer. The repeatable runner waits for each setup acknowledgement, records WebM and leaves a longer audio tail.

Excluded from accuracy and timing are two failed setup attempts before media (one without confirmed finalization), the dual-trigger pilot, the two long waits and the extra reversal pair. The pilot and first trigger case confirmed closure on the media channel even though the sideband missed the final acknowledgement. This small, single-voice English sample does not establish reliability for natural callers, other accents, screen turns or concurrent tasks.
