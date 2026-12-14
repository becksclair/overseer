# GPT-Live standby, 14 December 2026

A WebRTC call can stay connected at a lower rate while nobody is speaking. We use `gpt-live-1.1`, set `wake_policy` to `{ "type": "speech", "vad_threshold": 0.5 }` and set `idle_timeout_s` to 12 in the initial session request. We heard the opening greeting with the existing developer input. Both the data channel and the sideband received `session.paused` and `session.resumed`.

[OpenAI's session guide](https://developers.openai.com/api/docs/guides/live-conversations) describes the startup options. We tried 5, 12 and 45 seconds. Five could pause the call during the gap between the greeting and the first question. Twelve allowed a longer thinking pause than five, yet still paused during the 18.5-second noise test. We kept the default speech threshold and fixed both values at startup. There is too little evidence to recommend different settings per device.

## What releases a handoff

Observed with real calls and synthetic audio. These are provider behaviors we need to recheck when changing models.

- An open `session.delegation.created` kept inference active for the whole wait. A `session.thinking.append` alone left one cancelled handoff open through 73 seconds of silence.
- A `session.commentary.append` bearing the delegation ID released that hold, even when it only requested a hum. In the negative control the call paused, the real answer stayed queued until the next question, and we heard the count twice.
- With session-wide waiting cues and the ID reserved for the result, we heard one answer without another user turn. For two requests joined to one job, concluding the extra ID immediately before the answer produced one “Ah, there. Zero.” and the call paused again.
- Commentary alone could not wake a paused call. We heard a test result only after the next spoken question. For work initiated locally without a native handoff, the daemon therefore leaves a terminal callback pending during standby and checks it again on wake. The original delivery and call identity checks still apply.

On reconnect, a new handoff or new speech can establish that Live woke while the sideband was down. While paused, the daemon keeps partial replies in the final answer and holds screen results until wake or Clear.

A new watch nudge during standby falls back to a badge. Updates that reach the gateway replace queued speech about the same subject. The broker still coalesces alerts for that subject within 60 seconds. A coalesced update never reaches the gateway, so an older alert can still play after wake.

## Recorded calls

We listened to both channels of two calls through a compiled daemon with a private Fireworks configuration, a disposable ledger and a 35-second delay inside the real `list_watch_rules` tool. Each used two successful streaming requests to the Fireworks DeepSeek V4.1 Flash 1017 Ultrafast router on high effort. The router reported the matching DeepSeek model. The release does not change the operator default.

Times are seconds after the question fixture ended. The callback time comes from the ledger. Audible onset is the start of the recognition phrase in recorded playout.

| Expected | Tool result | Callback sent | Audible answer | Standby again |
| -------- | ----------: | ------------: | -------------: | ------------: |
| 0        |      40.715 |        43.007 |         43.989 |        56.819 |
| 2        |      39.606 |        41.492 |         42.368 |        55.134 |

Both calls woke from standby, kept the sung and hummed cues, spoke the correct count once and returned to standby. We heard “Ah. Zero.” and “Ah. Two.” There was no premature count or second answer. These two observations test delivery, not a latency guarantee.

On the WebRTC fixture, the opening words of “Copper seven” and “Magenta four” came through in quiet and with synthetic fan noise and clicks. Noise alone did not wake the call. After a longer pause we also heard “Copper seven” intact. On the Android emulator, the first “Copper seven” was missing from the input transcript on one wake. The same phrase worked while active, and four other wakes preserved the opening words. Replaying the captured microphone channel through the WebRTC fixture at thresholds 0.5 and 0.35 preserved both “Copper seven” and “Cobalt eight” after standby. On both replays Kate started answering the Cobalt prompt before it ended, then answered it in full. Neither threshold reproduced the Android miss. Its cause is unresolved. A physical phone and real room noise remain untested.

## Metering

One uninterrupted standby interval ran from 14.783 to 109.396 seconds on the same connection, or 94.613 seconds (1.58 minutes). The [usage counters](https://developers.openai.com/api/reference/resources/live) at close were 30 active, 37 paused and 67 total billable seconds. During standby the paused counter rose by six for each 15 seconds of elapsed time. It already includes the discount.

At the [published rates](https://developers.openai.com/api/docs/models/gpt-live-1.1) of $0.05 per active minute and $0.02 per standby minute, that interval saved approximately $0.047 compared with staying active. This estimate covers Live inference during that interval only. It excludes operator work and other charges.
