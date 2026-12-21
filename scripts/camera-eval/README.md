# Camera Evaluation Footage

Run commands from the repository root. The [clip manifest](./clips.json) selects two segments from [EPIC-KITCHENS-100](https://epic-kitchens.github.io/). The [question sets](./questions/) contain 36 timed questions with hand-checked answers and supporting frame timestamps. Keep media and results out of version control.

## Fetching Clips

Requirements: `bun` and `ffmpeg` on `PATH`.

```bash
bun run scripts/camera-eval/fetch-clips.ts
```

To fetch from a manifest stored outside the repository:

```bash
bun run scripts/camera-eval/fetch-clips.ts --manifest /path/to/clips.json
```

Clips are written to `footage/<clipId>.mp4` under `$OVERSEER_CAMERA_EVAL_DIR` (default `~/.local/share/overseer-camera-eval`). Existing files whose SHA-256 matches the manifest are skipped. If a freshly fetched file has a different SHA-256 than recorded in the manifest, the script fails when using the same `ffmpeg` version and warns when using a different `ffmpeg` version.

## Checking the kitchen fixtures offline

The continuous description runner was retired when GPT-Live gained video. Its [historical scores](../../docs/live-camera.md#earlier-camera-experiments) describe the earlier pipeline. The following checks cover the clip manifest and frame timing without downloading footage or calling a model. Install both `ffmpeg` and `ffprobe` to include the generated-video tests.

```bash
bun test scripts/camera-eval/fetch-clips.test.ts scripts/camera-eval/frames.test.ts
```

These tests do not replay video or score visual recall. To investigate a missed answer, compare the supporting frames available when the question was asked with the frames retained and then selected for examination. Inspect the images before attributing a miss to the model.

## Scoring a kitchen voice call

[live-call.ts](./live-call.ts) plays a fetched clip as the desktop camera and uses a second voice session to ask questions. This is a metered call with recorded evidence. Only run it with permission to record and an approved budget. Set `OPENAI_API_KEY`, `FIREWORKS_API_KEY` and `LANE_LIMIT_USD` (the approved cumulative limit for the camera-live lane) before running the example. The [spend ledger](./spend.ts) also checks the project budget before the call.

```bash
bun run scripts/camera-eval/live-call.ts --clip p18-05-kitchen --lane-limit-usd "$LANE_LIMIT_USD"
```

Use `--questions id,id` to select questions. `--no-judge` skips grading but still places the call. Check `live.json` in the reported evidence directory for the questions actually asked, their timing and the answers.

## Modifications

The source videos are modified before local storage: each clip is trimmed to the start offset and duration specified in the manifest, audio is stripped (`-an`), and video is scaled to 1280 px width (`scale=1280:-2`) and re-encoded to H.264 MP4.

## Attribution and License

Source footage is from the EPIC-KITCHENS-100 dataset by Dima Damen, Hazel Doughty, Giovanni Maria Farinella, Antonino Furnari, Evangelos Kazakos, Jian Ma, Davide Moltisanti, Jonathan Munro, Toby Perrett, Will Price, and Michael Wray (University of Bristol and University of Catania):

> Dima Damen, Hazel Doughty, Giovanni Maria Farinella, Antonino Furnari, Jian Ma, Evangelos Kazakos, Davide Moltisanti, Jonathan Munro, Toby Perrett, Will Price, and Michael Wray. _Rescaling Egocentric Vision_. International Journal of Computer Vision, 130(1):33–55, 2022.

EPIC-KITCHENS-100 is licensed under the [Creative Commons Attribution-NonCommercial 4.0 International License (CC BY-NC 4.0)](https://creativecommons.org/licenses/by-nc/4.0/). Use is non-commercial; attribution and this notice of trimming and scaling must be preserved.

## Cam Kontrol shared view

With a separate metered voice and vision allowance, run `OVERSEER_CAMERA_EVAL_DIR="$HOME/.local/share/overseer-camera-eval/cam-kontrol" bun --no-env-file scripts/camera-eval/cam-kontrol.ts --live`. The two GPT-Live participants use the self-test harness with a temporary home, an in-memory card generator, and recording disabled. The lab selects the Cam Kontrol source. The main process refuses real camera socket reads in scripted calls. Code checks that each trial got a reply naming the shown card and that the camera was off for the last one. Whether each reply described the card plainly, or reported the lost view, is left to an independent assessor: fill a copy of the evidence folder's `assessment-form.json` in as `assessment.json`, then settle it offline with `cam-kontrol.ts --rescore <evidence>`. Until then the trial is unverified.

The caller asks for a color and shape before and after a simulated turn, then asks what is visible after sharing stops. A correct run identifies both cards and acknowledges that the view has gone away. Check the spoken transcript in the local evidence directory for extra narration and stale guesses. This trial reserves $2 against the $15 camera lane per attempt, including failed attempts. It tests conversation and the renderer. It does not move hardware or authorize a connector.

For a supervised physical-camera check, use the conversation in [cam-kontrol-search.md](scenes/cam-kontrol-search.md) with a shared Cam Kontrol call. It exercises a temporary pan, a closer view, an observation and restoration. Get permission for the view and movement, keep recording off and use a separate metered allowance. Confirm the original mode, framing and zoom first. Verify a fresh post-move view against a known landmark, then check the restored settings and that the inspection ended. A status response alone cannot establish what the caller saw. The automated card test stays synthetic.
