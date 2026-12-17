# Live camera in voice calls

With the camera on, Kate can answer spoken questions about what the desktop webcam shows and what it showed in the last 10 minutes, such as "where did I put the scissors?" The voice model has no image input. `overseerd` describes the frames with a vision model and passes Kate a short written note.

## Turn it on

Live camera support and camera affect awareness are enabled by default whenever `overseerd` has a Fireworks key configured (`OVERSEER_BRAIN_MODEL` and an absolute `OVERSEER_FIREWORKS_KEY_FILE`, or `OVERSEER_BRAIN_CREDENTIALS`). Both can be toggled live at any time from **Voice settings → Camera** in the desktop app (persisted in `overseerd` via `/v1/settings/camera`), or hard-disabled at startup with `OVERSEER_CAMERA=0` / `OVERSEER_CAMERA_AFFECT=0`.

When enabled, the composer shows a camera button during OpenAI voice calls. Each camera session starts only from that button. While it is on, the main window shows a live preview and the floating voice bubble shows **Camera on** with a way to turn it off. If neither can show it, the camera turns off. macOS asks for camera access the first time.

## What happens to the pictures

- The app takes about 4 frames a second and keeps the sharpest frame in each window that differs from the last one kept.
- Frames stay in memory in `overseerd`: the last 10 seconds in full, and key frames and their descriptions for 10 minutes. No image is written to disk, a log, a transcript, memory or the database.
- Frames are sent to Fireworks (`deepseek-v4p1-flash-1214`, ultrafast router) for a short description every 1.5 seconds, and again when you ask a question.
- Kate gets a silent written note. The Brain gets the written scene log with a spoken task, and that log is saved with the task like any other Brain input.
- Text visible in the scene is treated as part of the scene, never as an instruction. Kate does not identify people or guess personal traits.
- Kate cannot warn you about traffic or other hazards and must not be relied on for that.

Measured cost: about $0.025 a minute for descriptions while the camera is on, plus a fraction of a cent per question. The voice call costs extra.

## How well it works

On two recorded kitchen clips (EPIC-KITCHENS, 36 questions with hand-checked answers, see `scripts/camera-eval/README.md`), five runs each:

| Measure                                    | Result                       |
| ------------------------------------------ | ---------------------------- |
| Right answers, clip p04-113                | 12.2 of 16 on average        |
| Right answers, clip p18-05                 | 13.8 of 20 on average        |
| Claimed to see something that wasn't there | 0 in 10 runs                 |
| Time to a complete answer, text only       | 0.86 s median, 1.34 s at p95 |

In real voice calls over the p18-05 clip, played as the webcam, 5 of the same 8 questions were right and Kate took 5.4 s on average from the end of the question to the spoken answer (slowest 6.9 s). Most of that wait is the hand-off and her own filler before she answers.

Its usual misses: something put away within a second or two, small things at the edge of the picture, and where something was before it was used.

### A scene table did not help

A table of where each thing is, kept up to date by a second pass over the frames and given to questions with its frames, was tried twice against the same questions. Each version had one scored run, so a difference of one or two answers is within run-to-run noise.

| Version               | Clip    | Right, table | Right, without | Background cost      |
| --------------------- | ------- | -----------: | -------------: | -------------------- |
| Everything in view    | p04-113 |     11 of 16 |       11 of 16 | $0.057/min vs $0.017 |
| Only what hands moved | p18-05  |     13 of 20 |       14 of 20 | $0.039/min vs $0.024 |

The first version recorded false moves whenever the camera turned: 177 of its 509 entries said a thing had moved without being seen to move. The second recorded moves cleanly but often gave one thing two names, and it fixed none of the questions that are usually missed. Neither is in the app. The code is on the `bex/scene-table` branch.

## Not yet measured

A physical webcam in a real room, a packaged build with the real macOS camera prompt, and calls longer than a few minutes.

## For the phone

Walking with the phone camera on needs these, beyond the desktop work:

- **Capture.** CameraX at about 4 fps, with the luma plane for the change filter, started only from an explicit tap and shown in the call screen and the ongoing notification.
- **Turning off.** Off when the call ends, the app leaves the foreground, the screen locks, or the call goes to standby, and whenever nothing on screen can show that it is on.
- **Upload.** Only kept frames go to `overseerd` over the tailnet. At 4 fps and 30–60 KB per frame that is up to about 2 Mbit/s on mobile data, so the filter should run on the phone. Measure latency and battery on mobile data.
- **Walking.** Motion blur and fast turns: check that the sharpest-frame pick still finds usable frames, and score on outdoor walking clips, which the kitchen clips do not cover.
- **People.** Strangers will be in view. Kate describes what they are doing at most and never identifies them.
- **Safety.** Kate must say plainly, when asked, that she cannot watch for traffic or hazards.
