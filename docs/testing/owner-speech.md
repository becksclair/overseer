# Checking speech reports

These observations are for [local diagnostics](../diagnostics-log.md) only. They do
not determine when to speak, interrupt a call, authorize a caller or identify a
speaker. On the phone line the observed voice is the caller's.

`client.owner-speech` goes over the current control connection. The capture device
reports `start` and `end`, plus `speaking` or `quiet` after a second without an
edge. Only incoming audio frames drive these updates. `atMs` estimates the start
of the first or the end of the last voiced frame. `detectedAtMs` is when the
detector had enough audio to decide. Both use the device's Unix clock. For the
bridge, frame arrival is the available clock, so the estimate includes transport
to the bridge. The desktop uses the audio clock and still sends its original
Computer Use edges independently.

The gateway logs edges, first contact and recovery as `owner.speech`. It counts
routine updates without logging each one. The `owner.speech.summary` at teardown
gives counts, last observation, age on the gateway clock and status. A call with
no report is `missing`, including calls with older apps. After three seconds
without a report it is `stale`. The next report counts a gap and restores
`current`. The two machines' clocks need not agree. An edge can be lost during
reconnection, so counts need not balance.

## Quick physical phone check

Use a test call with local diagnostics enabled. Filter the current log without
printing any conversation.

```sh
tail -f "$log" | jq --unbuffered 'select(.type == "owner.speech" or .type == "owner.speech.summary") |
  {type, phase, atMs, detectedAtMs, previous, status, starts, ends, reports, gaps, ageMs}'
```

1. On loudspeaker, ask for a long answer. Stay quiet for ten seconds, then
   repeat at high volume. Count any starts while only the loudspeaker plays.
2. Say a short English phrase and a quiet Spanish one with two seconds between
   them. Try “wait” and “espera” during playback. For each, look for a start
   and an end. Note missing, split or early edges and the decision delay
   (`detectedAtMs - atMs`). Check both ends of the call still sound normal.
3. Repeat on the earpiece and a headset, switching routes during the call.
   Background the app for one of the runs. Finish with five seconds of quiet,
   then hang up. Expect a current summary and no unexplained gaps. Note the
   route and volume for each failure.
4. In a separate test, suspend microphone capture for over three seconds and
   resume. Check for recovery from stale when frames return. Compare with an
   older app, which should finish with zero reports and missing status.

Only real hardware can establish routing delays, acoustic coupling, device
echo cancellation, capture timestamps, recording quality and battery drain.
For power, compare equal-duration calls with the same route, volume, screen
state and signal on both builds, measuring process CPU and battery current.

## Offline Android replay

The observer uses the existing WebRTC audio device callbacks. The microphone
tap precedes software echo cancellation. A rolling 300 ms spectrum of actual
playout estimates leakage, with separate gains below and above 400 Hz. A
different voice can still register while playout is active. The detector
requires six net active 10 ms frames and confirms an end after 500 ms of
quiet. It does not modify samples or enable another recorder.

Use Java 21 and 48 kHz mono signed little-endian PCM16 files starting at the
same instant. Omit the playout argument for a quiet room. Include at least
half a second of trailing silence. The output has relative milliseconds.

```sh
classes=$(mktemp -d)
src=apps/android/android/app/src/main/java/com/heliasar/overseer
javac -d "$classes" "$src/OwnerSpeech.java" "$src/OwnerSpeechDetector.java" scripts/ReplayOwnerSpeech.java
java -cp "$classes" com.heliasar.overseer.ReplayOwnerSpeech mic.pcm playout.pcm
```

### Development measurements

We used these recordings to tune the detector. No private
audio or transcripts are included. For each labeled clip, match the first
start frame overlapping the clip and the end of its last detected segment.
Count all extra starts as false, including splits at pauses inside the clip.
Timing columns are signed median milliseconds relative to clip boundaries
among matches. Negative means early. Clip boundaries include some quiet.
Decision times exclude network and control scheduling.

| Recording                                       | Clips | Misses | False starts | Start / end reported | Start / end decided |
| ----------------------------------------------- | ----: | -----: | -----------: | -------------------: | ------------------: |
| English, −30 dBFS                               |    25 |      0 |            6 |            +18 / −82 |          +78 / +418 |
| English, −42 dBFS                               |    25 |      0 |            7 |            +43 / −86 |         +103 / +414 |
| Spanish, −30 dBFS                               |    23 |      0 |            2 |            +10 / −34 |          +70 / +466 |
| Spanish, −42 dBFS                               |    23 |      0 |            2 |            +22 / −36 |          +82 / +464 |
| Music, 60 s                                     |     0 |      — |            1 |                    — |                   — |
| Television, 60 s                                |     0 |      — |           10 |                    — |                   — |
| Assistant alone, simulated phone speaker, 699 s |     0 |      — |            0 |                    — |                   — |
| Assistant alone, Chromium output, 66 s          |     0 |      — |            0 |                    — |                   — |
| Simulated phone, equal levels                   |    18 |      8 |            1 |          +208 / −972 |         +268 / −472 |
| Simulated phone, echo 10 dB louder              |    18 |     12 |            0 |         +1181 / −495 |          +1241 / +5 |
| Raw mix, echo 10 dB quieter                     |    18 |      4 |            1 |         +160 / −1109 |         +220 / −609 |
| Raw mix, equal levels                           |    18 |      9 |            1 |          +227 / −791 |         +287 / −291 |
| Raw mix, echo 10 dB louder                      |    18 |     13 |            0 |         +1174 / −591 |         +1234 / −91 |
| Chromium, echo 10 dB quieter                    |    18 |      3 |            2 |          +137 / −791 |         +197 / −291 |
| Chromium, equal levels                          |    18 |      9 |            2 |         +227 / −1163 |         +287 / −663 |
| Chromium, echo 10 dB louder                     |    18 |     14 |            1 |         +1196 / −651 |        +1256 / −151 |

The isolated clips came from recorded simulated callers, normalized by active
sample RMS with one second between clips. Background tests used a local
instrumental recording and [Apollo 8 television audio](https://commons.wikimedia.org/wiki/File:Apollo_8_Live_from_the_Moon.ogg)
at −36 dBFS without a playout reference. They occupied 11.65 s and 32.61 s
of detector time respectively. A television can sound exactly like a caller.

The overlapping runs reuse nine clips per language. The small speaker simulation
high-passed recorded playout at 450 Hz, applied soft clipping and a decaying
room response with 30, 90 or 160 ms delay. Mixed runs used 90 ms. The raw mixes
simulate a laptop room before software echo cancellation. Chromium
recordings are a separate stress test after browser audio processing, aligned
to the original microphone mix by cross-correlation. The Chromium echo-only portions
use the first 11 seconds per run. Loud overlap can erase nearly the whole
utterance or cause a very early end. These results do not establish that it
is safe to use the reports for turn taking.

On a Linux host running Java 21, the median per-file thread CPU mean was
about 15 µs per 10 ms capture/playout pair (0.15% of one core), including
buffer copies in the replay loop. This excludes Android scheduling, network
and runtime costs. Enabling the playback callback adds about 96 kB/s of temporary copies at
48 kHz mono. The detector reuses scratch arrays and keeps 30 × 20 band
levels. Reports add roughly one small control frame per second plus edges.
No extra capture thread, polling timer or wake lock is needed.
