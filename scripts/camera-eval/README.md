# Camera Evaluation Footage

Evaluation clips are downloaded from [EPIC-KITCHENS-100](https://epic-kitchens.github.io/) using HTTP range requests so only the trimmed segments listed in [`clips.json`](./clips.json) are fetched. Footage, extracted frames and run output are kept outside the repository under `$OVERSEER_CAMERA_EVAL_DIR` (default `~/.local/share/overseer-camera-eval`).

## Fetching Clips

Requirements: `bun` and `ffmpeg` on `PATH`.

```bash
bun run scripts/camera-eval/fetch-clips.ts
```

To fetch from a manifest stored outside the repository:

```bash
bun run scripts/camera-eval/fetch-clips.ts --manifest /path/to/clips.json
```

Clips are written to `$EVAL_DATA/footage/<clipId>.mp4`. Existing files whose SHA-256 matches the manifest are skipped. If a freshly fetched file has a different SHA-256 than recorded in the manifest, the script fails when using the same `ffmpeg` version and warns when using a different `ffmpeg` version.

## Scoring a watcher

`run.ts` plays a clip at the pace of a live camera, asks each question at its time and grades the answers. A watcher sees only frames and descriptions that would have existed by then, including each model's measured delay.

```bash
bun run scripts/camera-eval/run.ts \
  --clip ~/.local/share/overseer-camera-eval/footage/p04-113-kitchen.mp4 \
  --questions scripts/camera-eval/questions/p04-113-kitchen.json \
  --approach reexamine --describer deepseek-ultrafast --examiner deepseek-ultrafast \
  --lane-limit-usd 2
```

It needs `OPENAI_API_KEY` for the grader and the key of the chosen model. `--sample N` repeats a run with fresh model replies. Compare several samples, because the same setup swings by about three answers. Replies are cached on disk as text, never as images, and every paid call is added to `spend.jsonl`, which stops all runs at the project limit. For delays, run one question set at a time.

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
