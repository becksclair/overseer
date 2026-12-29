# Checking speech reports

These [local diagnostics](../diagnostics-log.md) do not drive call behavior or
identify a speaker. On a phone line the observed voice is the caller's. The
client advertises `ownerSpeech: 1` on start or resume and sends observations
only if the daemon echoes it in the session frame. Older peers send no reports.

Each `client.owner-speech` reports a `start` or `end`, or a `speaking` or
`quiet` snapshot after one second without an edge. Only incoming frames drive
snapshots. The client estimates the first or last voiced frame (`atMs`) and
the detector decision (`detectedAtMs`) in Unix milliseconds. The bridge uses
frame arrival, which includes transport to the bridge. Desktop uses the audio
clock and sends its speech edges for the desktop independently.

The gateway logs edges, first contact, recovery and route or canceller changes
as `owner.speech`. Routine updates count without individual log lines.
The `owner.speech.summary` at teardown includes totals and Android counts by
route. Android reports the active communication device class on the next
processed frame, even when the proximity sensor switches between the two
phone outputs. No product name or device ID is included. `echoCancellation`
is the effective implementation reported by WebRTC. Values include `platform`
(the phone's own), `software`, `software_and_platform`, `disabled` and `unknown`.

- With no reports the status is `missing`. After three seconds without an
  expected update it is `stale`. The next update counts a gap and restores
  `current`. Liveness uses gateway receipt times, independent of clock skew.
- Android mute, focus loss and observer failures emit `stopped`. This closes
  an open start (`stoppedSpeaking`) and suspends the expectation of updates.
  It is distinct from a measured speech end. A reconnect or handoff may lose
  an edge, so counts need not balance.

## Quick physical phone check

Use a test call with diagnostics enabled. Filter the current log without
printing any conversation.

```sh
tail -f "$log" | jq --unbuffered 'select(.type == "owner.speech" or .type == "owner.speech.summary") |
  {type, phase, atMs, detectedAtMs, previous, status, starts, ends, reports, gaps, ageMs,
   route, previousRoute, echoCancellation, routes}'
```

1. On loudspeaker, ask for a long answer. Stay quiet for ten seconds and
   repeat at high volume. Count starts from playback alone.
2. Say an English phrase and a quiet Spanish one with two seconds between
   them. Try “wait” and “espera” during playback. Keep talking after it stops.
   Check the edges and whether both ends of the call sound normal.
3. Bring the phone to your ear and away. Connect a wired headset, then a
   Bluetooth one. Repeat on each available route. Verify actual route changes
   and the effective echo canceller, including after switching back.
4. Mute mid-phrase for five seconds and resume. Repeat with a temporary focus
   loss. Look for `stopped` on the last known route, a fresh observation and
   no gap. Hang up muted, then call again on a different route. Listen for
   returning echo at the start. Check route counts after backgrounding the app
   and hanging up after five seconds of quiet. On the first phone run, record
   the `OverseerSpeech` lines from Android logcat for each hangup, including
   one call cancelled during setup.
   A separate run with an older daemon should yield no errors and no reports.

### Physical acceptance

The quick check cannot clear a route. Use the summaries to identify routes
actually used. Test each separately, including wired and Bluetooth separately.
Keep an unavailable or unknown route unverified.

1. With independent timing labels on the capture clock, collect **at least
   60 utterances in English and Spanish combined while the assistant is silent**
   including quiet and short phrases, and **at least 60 more entirely during
   playback**. Include both languages in each set. Also measure playback alone
   and cases where the owner continues for at least 500 ms after playback stops.
   Keep route and volume fixed per run. Check the log for missing reports,
   gaps, stops and route changes before scoring. Repeat affected trials.
2. Score each route against the limits below. Replay result delivery using
   the raw segments from each phone run. Preserve every start, end and pause
   within an utterance, including splits that the aggregate end score hides.
   At most 10% of results may land on the owner's speech on any route.
   Keep the feature flag off until the used routes pass on hardware. A
   failing route needs the word-based fallback in the future delivery path.
   Run two of the eight final scenes on a physical loudspeaker.
3. Only hardware can establish acoustic coupling, device cancellation, actual
   timestamp offsets and energy cost. Compare CPU and battery current on
   equal-duration calls with the same route, volume, screen and signal.

## Replay and scoring

The observer reads 10 ms mono frames after WebRTC audio processing. It uses
an adaptive RMS threshold, six net active frames for onset and 500 ms of
quiet for an end. It measures durations on a monotonic clock and converts
to Unix time when reporting. The capture timestamp comes from AudioRecord
when available. No extra recorder, playout copy, timer or wake lock is needed.

Use Java 21 and 48 kHz mono signed little-endian PCM16 **after** cancellation.
Include at least half a second of trailing silence. The Java replay emits
relative milliseconds. Supply independent labels in the same time base.

```sh
classes=$(mktemp -d)
src=apps/android/android/app/src/main/java/com/heliasar/overseer
javac -d "$classes" "$src/OwnerSpeech.java" "$src/OwnerSpeechDetector.java" scripts/ReplayOwnerSpeech.java
java -cp "$classes" com.heliasar.overseer.ReplayOwnerSpeech processed.pcm > observations.csv
bun scripts/score-owner-speech.ts route.json observations.csv
```

For a single uninterrupted physical session, use its own Unix timestamps in
the labels and export only the observation fields from the diagnostics log.

```sh
{ echo phase,atMs,detectedAtMs
  jq -r --arg session "$session" 'select(.session == $session and .type == "owner.speech") |
    [.phase, .atMs, .detectedAtMs] | join(",")' "$log"
} > observations.csv
```

The label file lists ordered utterances and playout intervals in milliseconds.
Only add `results` with `onOwner` and `total` from the separate delivery replay.

```json
{
  "route": "earpiece",
  "utterances": [
    { "startMs": 1000, "endMs": 2600, "language": "en" },
    { "startMs": 5000, "endMs": 6400, "language": "es" }
  ],
  "playout": [[4000, 8000]]
}
```

Count a miss if no start frame overlaps the utterance with a decision by its
end. Start lateness uses the first decision. End earliness uses the last
segment's reported sound time. Extra starts within a clip count separately,
including splits at pauses. The checks use nonnegative errors and nearest-rank
percentiles. Recovery is zero if speech was already detected when playback
stopped. A missing recovery fails the check. Playback-alone rates exclude all
labeled owner speech. Timing excludes network and control scheduling.

## Development evidence

**No physical route has passed yet.** The offline runs use recorded simulated
callers and the desktop WebRTC audio processor with echo cancellation, noise
suppression and gain control. They reuse 25 English and 23 Spanish clips,
repeating some at a second level to make 30 per language per condition.
Each run includes 60 isolated, 60 fully overlapping and 24 recovery trials.
The 253 seconds of playback alone include intervals between utterances.
Clip boundaries include some quiet. These are development measurements.

| Measurement                      | Limit                           |  Earpiece |     Wired | Bluetooth |   Loudspeaker |
| -------------------------------- | ------------------------------- | --------: | --------: | --------: | ------------: |
| Alone missed                     | ≤2/60                           |      0/60 |      0/60 |      0/60 |          0/60 |
| Alone start late, ms p50 / p90   | ≤200 / 400                      |  90 / 110 |  90 / 110 |  90 / 110 |      90 / 110 |
| Alone end early, ms p50 / p90    | p90 ≤300                        |   33 / 89 |   33 / 89 |   33 / 89 |       33 / 89 |
| All ends early, ms p50 / p90     | p90 ≤300                        |  36 / 129 |  33 / 105 |  36 / 115 |  **44 / 394** |
| Playback alone, false starts/min | ≤1, loudspeaker ≤3              |         0 |         0 |         0 |          0.24 |
| Overlap missed                   | ≤25%, loudspeaker measured only |      0/60 |      0/60 |      0/60 |          3/60 |
| Recovery, ms p50 / p90 / max     | all ≤500                        | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 240 / 270 |
| Extra starts inside clips        | counted                         |        24 |        23 |        23 |            37 |
| Results over owner               | ≤10%                            |   pending |   pending |   pending |       pending |

The route names represent **simulated leakage levels**. The same recordings
play at −30 or −42 dBFS with a noise floor of −68 dBFS. The simulated echo
has a 450 Hz high-pass filter, soft clipping, a decaying room response and
90 ms delay. Echo levels are −50 dBFS for earpiece, none for wired, −60 dBFS
for Bluetooth and −30 dBFS for loudspeaker. These assumptions do not predict
an individual phone's behavior. Loudspeaker end timing exceeds the limit.

Additional recordings below use signed p50 / p90 milliseconds relative to
clip boundaries. Negative means early. The music was an instrumental track
and the [television audio](https://commons.wikimedia.org/wiki/File:Apollo_8_Live_from_the_Moon.ogg)
was a broadcast, both at −36 dBFS. Other voices can trigger this detector.

| Recording                                  | Missed | Extra or false starts | Start decision | End sound |
| ------------------------------------------ | -----: | --------------------: | -------------: | --------: |
| English, −30 dBFS                          |   0/25 |                     6 |       93 / 103 | −47 / −27 |
| English, −42 dBFS                          |   0/25 |                     6 |       93 / 103 | −47 / −27 |
| Spanish, −30 dBFS                          |   0/23 |                     2 |        87 / 91 |  −20 / −4 |
| Spanish, −42 dBFS                          |   0/23 |                     2 |        87 / 92 |  −20 / −4 |
| Music, 60 s                                |      — |                     3 |              — |         — |
| Television, 60 s                           |      — |                    16 |              — |         — |
| Two cold starts with loud echo alone, 22 s |      — |                     2 |              — |         — |

The cold starts produced 2.66 seconds of false speech while cancellation
settled. Short calls can therefore fare worse than the continuous run.

The Java 21 host replay used 2.1–3.2 µs of thread CPU per 10 ms frame
(0.02–0.032% of one core), including conversion to float. This excludes the
existing audio processor, Android callback overhead, scheduling and network.
The native hook supplies a direct buffer. The observer retains no samples.

### Between calls

Android WebRTC 150 exposes one process-wide processor for the capture hook.
At hangup we mute and stop physical input. WebRTC can restart its input loop
when we apply raw options, so we disable access to AudioRecord first and
pace the remaining silent callbacks at one 10 ms frame per iteration.

The Android logcat tag `OverseerSpeech` reports `processingReset` and
`durationMs` for the reset step, including stopping input. When present,
`applyMs` isolates applying and checking the filter settings. `UNUSED`
means setup ended before capture or remote audio could leave any history.
`CLEARED` means WebRTC confirmed all four software components were off.
Both allow reuse. `STILL_ACTIVE` means a component remained on and
`UNAVAILABLE` means the reset could not be verified. In either case later
calls in that process use their own default processors without the observer.

The opt-in `OwnerSpeechCaptureTest` cancels setup before the local offer,
then runs three consecutive local calls on a disposable Android 16 emulator
with `-e speechLoopback 1`. Each negotiates, detects a tone after software
cancellation, mutes and resumes. The test checks WebRTC's native
reinitialization callback at both muted and live hangup. No remote service
or acoustic echo is involved.

To repeat the desktop WebRTC 150.7871.3.5 replay, feed 25 seconds of audio
through a 48 kHz mono processor. Use 10 ms frames, 100 ms of leading
silence, a 30 ms reported delay and a half-amplitude delayed copy as the
only microphone input. Enable software echo cancellation, high noise
suppression, fixed digital gain control and high-pass filtering. Change the
echo delay and repeat the first two seconds. Compare a fresh processor with
no hooks, a reused one with unchanged settings, and one switched to raw then
back to the call settings. Only the first call on each processor gets an
explicit format initialization.

| Playback | Echo delay, ms | Fresh, dBFS | Reused, dBFS | Reset, dBFS |
| -------- | -------------- | ----------: | -----------: | ----------: |
| English  | 90 → 40        |       −63.5 |        −27.0 |       −63.5 |
| English  | 40 → 160       |       −62.4 |        −31.3 |       −62.4 |
| Spanish  | 90 → 40        |       −84.7 |        −24.9 |       −84.7 |
| Spanish  | 40 → 160       |       −87.0 |        −26.0 |       −87.0 |

After reset, all 96,000 output samples per trial matched the fresh processor.
These measurements isolate filter history. They cannot establish a phone's
acoustic behavior or its hardware canceller's state.
