# Camera evaluation stand-ins: cueing the caller and playing a clip as the webcam, 2026-12-17

A live camera evaluation has a simulated caller, a second `gpt-live-1.1` session, and a video clip
in place of the webcam. This records how to cue the one and play the other.

## Cueing the caller

Send `session.instructions.append` with the note from `cueNote` (`scripts/camera-eval/partner-script.ts`);
`cueEvent` builds it. The caller's brief is `scripts/camera-eval/scenes/kitchen-joe.md`.

Measured by `scripts/camera-eval/cue-probe.ts --live` over the primary WebSocket, not WebRTC, with
`say` as the other side. Each row is one session of five cues: three in quiet, two sent 2 s into
about 9 s of speech. Times run from sending the cue to the arrival of the question's first word.

| Method                                           | In quiet (s)  | While the other side talks (s) | Notes                        |
| ------------------------------------------------ | ------------- | ------------------------------ | ---------------------------- |
| `instructions.append`                            | 1.1, 1.1, 2.5 | 10.1, 9.8                      | Chosen                       |
| `thinking.append`                                | 2.1, 0.9, 1.4 | 8.5, 2.5                       | Documented as silent context |
| `commentary.append`                              | 5.2, 1.0, 3.5 | dropped, 11.8                  |                              |
| `partnerCueEvent` (commentary, "in these words") | 1.1, 0.7, 0.8 | 2.4, 2.1                       | Verbatim, and cuts in        |
| instructions, "as soon as you get this"          | 0.8, 1.6, 0.8 | 9.9, 10.1                      | No faster when talked over   |
| thinking, same addition                          | 2.1, 1.0, 1.2 | 11.0, 2.6                      |                              |
| commentary, same addition                        | 1.3, 1.2, 1.9 | 8.7, 9.3                       |                              |

- No question was asked twice and no note was read aloud, in 40 cues. Two were not asked within
  the 14 s watched: the commentary one above, and one in a second instructions session (below).
- A second `instructions.append` session with the final code asked after 1.7, 1.2 and 2.0 s in
  quiet and 10.9 s talked over. In its other talked-over cue he began "Quick thing though," at
  13.6 s and the probe's scripted answer spoke over him at 14 s.
- With the plain note the caller usually waits for the other side to finish. That is why the pacer
  waits 12 s of his own silence before repeating a cue, and why a question's window should be at
  least 20 s.
- Transcript text arrived no more than 0.6 s before the start of its audio (and at most 0.3 s
  after). `start_ms` was offset from arrival by amounts that differed by seconds between
  sessions, so the runner stamps each delta with the clip time when it arrives.
- Not measured: WebRTC timing, or a real Kate as the other side.

## Playing a clip as the webcam

Play the clip in a video element and pass `video.captureStream()` to `captureCamera`
(`apps/desktop/src/camera-capture.ts`). Make the file with
`scripts/camera-eval/clip-webcam.ts` (VP9 WebM).

The clip time of a frame is `video.currentTime` when it is delivered. One offset,
`video.currentTime - (now - capture.startedAtMs)`, also holds while playback does not stall. The
runner decides when the clip starts by calling `play()`, and the stream ends with the clip.

`scripts/camera-eval/webcam-probe.ts` read a frame number back from 959 captured frames over 4
minutes in headless Chromium 159 (Playwright), at 4 frames a second from a 10 fps source:

| Stand-in           | Estimate of clip time     | Error (ms) | Drift over 4 min |
| ------------------ | ------------------------- | ---------- | ---------------- |
| `captureStream()`  | `video.currentTime`       | -53 to 0   | 0 ms             |
| Fake device, Y4M   | time since `getUserMedia` | -49 to 53  | 10 ms            |
| Fake device, MJPEG | time since `getUserMedia` | -49 to 51  | 1 ms             |

The bar code is exact to one source frame, so errors within 50 ms are agreement.

The fake device (`--use-fake-device-for-media-stream` with `--use-file-for-fake-video-capture`)
also works, and is the way to exercise `getUserMedia` itself:

- It starts the file when the camera is opened, loops it without saying so, and starts again from
  the beginning when the camera is reopened.
- It reads the Y4M frame rate, and plays MJPEG at 30 fps whatever it was encoded at. A 10 fps
  MJPEG ran three times too fast.
- Electron 45.4.1 honours both switches set with `app.commandLine.appendSwitch` before `ready`,
  and `captureStream()` works there from a `file://` page. Checked in a Linux arm64 container
  under Xvfb, over 12 s and 6 s; not checked in Electron on macOS.

File sizes for 4 minutes of 720p kitchen footage:

| Format | Frame rate | 640 px wide | 1280 px wide      |
| ------ | ---------- | ----------- | ----------------- |
| WebM   | 10         | 13 MB       | 34 MB             |
| MJPEG  | 30         | 148 MB      | 381 MB            |
| Y4M    | 10         | 829 MB      | 3.3 GB (computed) |

A 1280 px Y4M was not played. The footage run was 3 minutes long and was repeated to 4.
