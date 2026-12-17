# Camera Affect-Awareness Evaluation Fixtures

This directory contains the reproducible manifest, downloader/splicer, Zod schemas, and two-pass visually verified ground-truth labels for evaluating Overseer's local camera affect-awareness pipeline (`@overseer/camera-affect`).

No video, audio, image, or contact-sheet files are committed to this repository. All downloaded source assets, extracted archive members, spliced continuous H.264 MP4 sequences, and visual verification frames live outside the repository under `$OVERSEER_AFFECT_EVAL_DIR` (default `~/.local/share/overseer-affect-eval`).

## Quick Start

Requirements: `bun`, `curl`, `unzip`, and `ffmpeg` on `PATH`.

```bash
# Download verified source clips and splice all 7 continuous sequences
bun run scripts/affect-eval/fetch-clips.ts

# Build a single sequence only
bun run scripts/affect-eval/fetch-clips.ts --sequence tune-hard-negatives-01

# Use a custom data directory
OVERSEER_AFFECT_EVAL_DIR=/path/to/eval-data bun run scripts/affect-eval/fetch-clips.ts
```

Spliced sequences are written to `$OVERSEER_AFFECT_EVAL_DIR/sequences/<sequenceId>.mp4`. Source archives/clips are verified by exact SHA-256 before extraction. Spliced sequences are verified against the manifest SHA-256: matching existing files are skipped, mismatches fail under the same `ffmpeg` version (`9.1`) and warn under a different `ffmpeg` version.

## Continuous Sequence Design & Split Discipline

Every sequence is **2.7–3.1 minutes (162–186 s)** of continuous 1280×720 30 fps H.264 MP4 with 48 kHz stereo AAC audio so the 60 s rolling EMA personal baseline, persistence windows, speech masking, visual-verbal contradictions, owner-only face gate, and 10-minute `direct_inquire` cooldown are genuinely exercised.

**Strict Tuning vs. Held-Out Isolation:** Tuning and held-out sequences share **zero actors** and **zero source files**. `AffectClipsManifestSchema` enforces this invariant automatically.

| Sequence                            | Split      | Owner Actor          | Duration | Key Scenarios Tested                                                                                                                                                                                                                            |
| ----------------------------------- | ---------- | -------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tune-hard-negatives-01`            | `tuning`   | `wikimedia-pleclown` | 164 s    | 64 s neutral screen scanning, repeated slow blinks, brow squint, skeptical one-eye squint, gaze-away eye-roll, brief surprise flash, recovery (`0 direct_inquire`)                                                                              |
| `tune-talking-hard-negatives-02`    | `tuning`   | `ravdess-actor-01`   | 162 s    | 66 s neutral/calm baseline, 30 s speech-masked animated talking with 48 kHz audio, isolated 3 s surprise/squint flashes, recovery (`0 direct_inquire`)                                                                                          |
| `tune-gradual-fatigue-sad-01`       | `tuning`   | `ravdess-actor-01`   | 180 s    | 66 s baseline, gradual fatigue/quiet sadness, `verbal_fine_visual_slump` contradiction, sustained quiet sadness, `smiling_while_venting` contradiction, recovery                                                                                |
| `tune-amused-frustrated-01`         | `tuning`   | `ravdess-actor-02`   | 174 s    | 66 s baseline, genuine Duchenne amusement, brief `smile_flash` / `eyebrow_raise_flash` / `brow_furrow_flash` micro-expressions, sustained frustration, recovery                                                                                 |
| `tune-acute-distress-owner-01`      | `tuning`   | `ravdess-actor-01`   | 186 s    | 66 s owner baseline, 18 s non-owner stranger distress (`ravdess-actor-02`, must be ignored), owner baseline return, 21 s owner acute distress (`direct_inquire` once), settling, 18 s second owner distress within 10 min (cooldown suppressed) |
| `heldout-mixed-negatives-01`        | `held-out` | `ravdess-actor-03`   | 168 s    | 66 s owner baseline, animated talking + brief surprise/squint flashes, 18 s non-owner office-desk stranger (`wikimedia-wikitongues-alana`, must be ignored), recovery, 21 s mild frustration (`0 direct_inquire`)                               |
| `heldout-distress-contradiction-01` | `held-out` | `ravdess-actor-04`   | 174 s    | 66 s pure neutral baseline, gradual quiet sadness + `verbal_fine_visual_slump` contradiction, sustained quiet sadness, neutral settling, 21 s verified acute distress (`direct_inquire` once), recovery                                         |

## Two-Pass Visual Verification

Each sequence was verified by extracting keyframes every 3 s (`fps=1/3:start_time=1.5`) plus a full-timeline contact sheet into `$OVERSEER_AFFECT_EVAL_DIR/verify/<sequenceId>/` (outside the repository):

1. **Pass 1 (full-timeline visual sweep):** Inspected every sequence's contact sheet to record visible facial state, intensity, face quality, and boundary artifacts. Pass 1 caught smiling calm (`02-02`) clips inside `ravdess-actor-04`'s initial gradual-sadness window and a slight smile on `ravdess-actor-01`'s `grad-08`, prompting clean re-splices before finalizing checksums.
2. **Pass 2 (independent high-resolution review):** Re-inspected 640 px individual keyframes at transition boundaries, physiological look-alikes, contradiction turns, non-owner cuts, and acute-distress peaks, resolving 3 intensity/tier refinements (recorded verbatim in each label file's `verification.disagreementsResolved` array).

Across all 7 sequences (39 windows, 403 extracted keyframes), Pass 1 and Pass 2 achieved **36 / 39 (92.3%)** initial window agreement with 3 refinements resolved cleanly before lock.

## Modifications

Downloaded source videos are modified locally when constructing spliced evaluation sequences:

- Source clips are trimmed to the exact `trimStartS` and `durationS` offsets specified in [`clips.json`](./clips.json).
- Video frames are scaled and letterboxed as needed to `1280×720` (`yuv420p`, `30 fps`, H.264 `libx264`, `-crf 23`, `-preset fast`, bit-exact flags, metadata stripped).
- Source speech audio is preserved and resampled to `48000 Hz` stereo AAC (`128 kbps`) for RAVDESS and Wikitongues segments; silent facial-movement clips (`wikimedia-pleclown`) receive synthesized 48 kHz stereo silence (`anullsrc`) for uniform container muxing.
- Segments are concatenated into continuous 2.7–3.1 minute MP4 files under `$OVERSEER_AFFECT_EVAL_DIR/sequences/`.

## Source Attribution, Licenses, and Skipped Hosts

Every source URL in [`clips.json`](./clips.json) was verified for direct unauthenticated HTTP download and explicit Creative Commons licensing:

1. **RAVDESS — The Ryerson Audio-Visual Database of Emotional Speech and Song** (Actors 01, 02, 03, and 04; Zenodo record `1188976`):
   - **License:** [Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)](https://creativecommons.org/licenses/by-nc-sa/4.0/)
   - **Citation:** Livingstone SR, Russo FA (2018). _The Ryerson Audio-Visual Database of Emotional Speech and Song (RAVDESS): A dynamic, multimodal set of facial and vocal expressions in North American English._ PLoS ONE 13(5): e0196391. DOI: `10.5281/zenodo.1188976`.
   - **Direct URLs:** `https://zenodo.org/api/records/1188976/files/Video_Speech_Actor_{01,02,03,04}.zip/content`
   - **Use notice:** Evaluation fixtures are strictly non-commercial; attribution, share-alike notice, and modification notes above must be preserved.

2. **Clément Bucco-Lechat — Facial Movement Series (Wikimedia Commons, 2014-05-29)**:
   - **Files:** `20140529 - Va et vient.webm`, `Blinking.webm`, `Frowning.webm`, `Badly surprised.webm`, `Rolling eyes.webm`, `Surprised.webm`, `Smiling.webm`
   - **License:** [Creative Commons Attribution-ShareAlike 3.0 Unported (CC BY-SA 3.0)](https://creativecommons.org/licenses/by-sa/3.0/)
   - **Attribution:** Clément Bucco-Lechat (Own work, Wikimedia Commons)

3. **Wikitongues — Alana speaking Ossetian (Wikimedia Commons)**:
   - **File:** `WIKITONGUES- Alana speaking Ossetian.webm`
   - **License:** [Creative Commons Attribution 3.0 Unported (CC BY 3.0)](https://creativecommons.org/licenses/by/3.0/)
   - **Attribution:** Wikitongues (`https://commons.wikimedia.org/wiki/File:WIKITONGUES-_Alana_speaking_Ossetian.webm`)

### External Hosts Explicitly Skipped

- **Pexels (`pexels.com`)** and **Pixabay (`pixabay.com`)** returned `HTTP/2 403` with `cf-mitigated: challenge` (Cloudflare anti-bot challenge) on direct HTTP requests and were skipped in favor of verified direct-download **Zenodo** and **Wikimedia Commons** assets.
