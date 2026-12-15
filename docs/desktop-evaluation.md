# Verify Mac Computer Use with Joe and Kate

Run this check only in a disposable Mac with a synthetic profile. Use one Sky Box
operator for the guest display. Only Kate may do the work in the scored scene.
Use the [voice verification guide](../.agents/skills/verify-overseer-voice/SKILL.md)
and [Joe’s scene](../.agents/skills/verify-overseer-voice/scenes/desktop-joe.md).

## Prepare the guest

1. Build the packaged Mac app and the [voice harness](../scripts/voice-desktop-harness.ts).
   The app must start its own signed helper. A source daemon or remote control URL
   cannot exercise this ownership boundary. Use an empty test home, no production
   memory settings and no live personal account in the browser.
2. Run `bun --no-env-file scripts/desktop-fixture.ts setup --root "$HOME/Desktop/Workshop-Eval"`
   in the guest or use the compiled equivalent. Preserve the manifest. It records
   the source and control hashes, folder names and expected drawing. Put Finder
   on the fixture root and open a blank, signed-out Excalidraw canvas.
3. Before recording, verify Sky CUA Service permissions and read both windows with
   the same service and profile. Check the guest agent, real app launch, relaunch
   and the browser’s site-specific download setting. Look behind the front window
   for other dialogs. Do not grant unrelated permissions or change global defaults.
   An unexpected permission prompt during a scored interaction fails that take.
4. Record a 90-second `--rehearse` run under representative load. It needs no
   service keys or model calls. Compare the alternating caller and assistant
   tones to the numbered white and blue flashes, including the end. Inspect the
   video separately from the page’s drawing timestamps. A moving marker tests
   continuous motion and can miss problems capturing a change on an idle screen.

A missing or unverified audio interval fails the recording. A verified pause
of at least 250 ms, or more than 200 ms paused in any 10 seconds, also fails.
Keep the original timing files even when a run fails.

## Run the scene

Start guest-only video before the app. Measure guest epoch time against the
midpoint of host times immediately before and after the clock query. Record
the signed difference and an uncertainty of at least half the round trip.
Keep the recorder receipt and original video together.

Use the harness’s dry run before `--live`. For a live run use approved test
credentials on stdin, the real packaged app and a new private evidence directory.
The harness connects Joe and Kate with synthetic audio. It controls the call,
the composer switch and the delivery of the caller’s lines. It must not simulate
the operator, a file move, drawing, export or reopen. Joe speaks the corrections
and questions. Keep the driver passive until the scored interaction ends.

Monitor both sessions and every Brain request. The default scene limit is 140
requests. For multiple tasks, `--max-requests 240` allows up to 240 across the
call while each task stays capped at 140. Calls without an identifiable task
count against the busiest one. Leave out `--max-usd` to meter without a cost
stop. The repetition, elapsed time and unreadable usage checks remain active.

To interrupt a run, send SIGTERM to the harness PID in `run.json`. Leave the
app alive so the harness can turn off Computer Use, close both voice sessions
and save its audio. Allow 75 seconds before forcing either process to exit.
Exit 3 means the run stopped early and saved the report and client recording.
If only `recording-partial.wav` survives, use it for listening, never timing.

Measure voice usage on each session separately. Count cumulative voice seconds
once and sum per-inference Brain usage. Keep missing close receipts unconfirmed.
Stop on a loop or timeout. Preserve the evidence from failed attempts. Never
fill missing client audio from a provider recording to score playback.

## Check the work

- Check the off-state Finder answer, the explicit switch, the correction from
  Archive to Ready and a progress answer during the drawing. Check that unrelated
  speech only pauses work and that Stop prevents subsequent input. Observe
  switch-off separately.
- Verify that only `launch-brief.txt` moved, all controls match their original
  hashes and `pending-drop.txt` stayed in Inbox. Verify the two labeled boxes,
  rightward arrow, saved editable document and exported PNG in Drawings.
  Reopen from disk and inspect the actual content. A download elsewhere is
  insufficient. A successful keypress proves only that the input was delivered.
- Run the [independent scorer](../scripts/desktop-fixture-score.ts) on the guest
  with `desktop-fixture score --manifest <manifest> --require-drawing both`.
  Include `--evidence <review.json> --require-evidence` to score observed
  events as well. A filesystem-only result cannot establish an interruption,
  a spoken claim or a reopen.

## Inspect the recording

In a private evidence directory, run the [timeline tool](../scripts/desktop-timeline.ts)
against the unmodified files. Supply the actual guest minus host offset in milliseconds.

```sh
bun --no-env-file scripts/desktop-timeline.ts "$evidence" --take "$receipt" \
  --guest-minus-host-ms "$offset" --clock-uncertainty-ms "$uncertainty" --mux
```

Inspect `desktop-timeline.json` and `desktop-mux.mp4`. Exit 2 flags missing
evidence, a failure or a rehearsal. An invalid audio clock prevents a scored
mux. The uncut stereo WAV carries Joe on the left and Kate on the right.
Use `voiceEvents` for partner turns. Transcript arrival and final delivery
can precede the audible result. Measure playback from the received audio.

For audible results, listen to the uncut mix and follow the annotation schema
in the timeline tool. Repeat the command with `--annotations <claims.json>`
in place of `--mux`. The reviewed file keeps the original gaps and links
each claim to its request and readback. A reviewer cannot manufacture a missing
native readback. Retain the original recording and the review separately.

Keep recordings, trace data and fixture artifacts private and outside the
repository. Production trace collection is off by default. The opt-in control
trace contains timing, operation categories, hashed identifiers, usage and
verified outcomes. It excludes raw prompts, tool arguments, image bytes, window
content and private model reasoning.
