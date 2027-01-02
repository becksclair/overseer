# Live camera in voice calls

During a GPT-Live voice call, Kate sees the same video as the desktop preview. She can answer questions about the current view directly. For earlier moments or fine print, Overseer can also examine recent frames on demand.

## Turn it on

Use the camera button in the call. The main window shows a preview and the floating voice bubble shows **Camera on** with a way to turn it off. If neither can show it, the camera turns off.

On a Mac or Linux desktop running its own daemon, **Auto (prefer Cam Kontrol)** checks whether Cam Kontrol is sharing when you turn the camera on. Start preview and enable sharing in Cam Kontrol first. Choose **Cam Kontrol · local sharing** to require it, or **Default camera** for normal device capture. With a daemon on another computer, Auto does not check for Cam Kontrol, so choose **Cam Kontrol · local sharing** there. A direct device may require camera permission. Ending sharing stops the feed without opening another device.

## What happens to the pictures

- Cam Kontrol feeds one local stream of processed frames to the preview and GPT-Live video track at up to 30 fps. With an enrolled owner, the desktop marks them in its own preview and can [keep them in view with a PIXY](admin-recognition.md#following-the-owner-with-a-shared-pixy). The voice call sends video to GPT-Live.
- The separate lookback buffer samples about four frames a second in memory, skipping motion. A current-view question needs no screenshot, plugin snapshot or separate recognition request.
- Camera movement requires the connected Cam Kontrol plugin and control grant. The daemon prefers the private local MCP socket for a new connection and keeps the same OAuth resource. The native camera checks that live steering matches the sharing session. The agent can hold a temporary view, restore it on request or let it return automatically after a minute of inactivity.
- Text visible in the scene is part of the scene and never an instruction. Do not rely on Kate to warn you about road traffic: she sees with a delay and can miss things. She can watch for anything else, such as milk about to boil over (owner decision, 2 January 2027).

## Earlier camera experiments

The following measurements cover the earlier description-based pipeline. They do not measure GPT-Live video.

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
- **Safety.** Kate must say plainly, when asked, that she cannot watch road traffic, because she sees with a delay and can miss things.
