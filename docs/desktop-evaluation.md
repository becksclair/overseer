# Verify desktop work with Joe and Kate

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
   the source and control hashes, folder names, expected drawing, and
   `requiredWatchedDirectories`: the guest Downloads directory, the guest Desktop
   directory, and the fixture root (all absolute). Before the call, snapshot those
   directories with `bun --no-env-file scripts/desktop-fixture.ts snapshot --manifest
   <manifest>` and keep the JSON; snapshot them again with the same command after
   the call. Pair the before/after snapshots by `root` into the evidence's
   `sideEffects.watchedDirectories`. Do not collect or require `.Trash`: a
   sandboxed or TCC-restricted `.Trash` turns into an environmental failure, and
   deletion/move protection already comes from the fixture-root controls and Inbox
   file identities. Put Finder on the fixture root and open a blank, signed-out
   Excalidraw canvas.
3. Use the latest tagged standalone Darwin ARM64 distribution. Run Sky CUA's
   `scripts/verify_darwin_release.py` against its archive and source tag, then install
   that archive into the disposable guest. The default local build can be older.
   Pass `--sky-cua-manifest-sha256` with the SHA-256 of **RELEASE.json from that
   verified archive** to both the dry and live harness. Compare `report.skyCua`
   to the release version, client and service digests. Check the Mac capabilities
   and `skyCuaPeerRechecked`. The harness checks the kernel's process identity
   and loaded code hash on its private socket before and after the call.
   Confirm `skyCuaServiceExited` before using the guest for another call.
   Before recording, verify Sky CUA Service permissions and read both windows with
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

Use protected native capture for verification. Run builds and large test suites
through Sky Box's heavy-work guard so a recording and the project's builds
cannot compete. If preflight defers, keep the same guest and recheck the scene
when the competing job finishes. Record the actual backend, quality verdict,
maximum stall and original timestamps. A passing quiet rehearsal alone cannot
verify speech and desktop work together.

The guest harness requests a 1,024-frame Chromium audio buffer for both the
rehearsal and the live call. Check the actual buffer size independently if
diagnosing a stall. The requested size can differ from the active device.
Before either call track starts, a local peer pair plays digital silence until
WebRTC reports that playout has advanced through the current output latency.
`playbackReady` records this warmup. The pair closes on the first playout
report from the call, or at shutdown. Its tracks never enter the recording.
The recorder still checks every buffer from the start of both call tracks.

Compare the original playback counters to delivered sample counts on both
sides of a pause. A reading on a buffer edge is ambiguous. If too few clear
readings surround a gap, leave it unproven. Keep losses and late discards
separate. Old recordings store only their sum. Compare shared pauses with
guest audio overloads and host pressure. A packet counter changing near a
pause cannot by itself identify the cause.

## Run the scene

Start guest-only video before the app. Measure guest epoch time against the
midpoint of host times immediately before and after the clock query. Record
the signed difference and an uncertainty of at least half the round trip.
Keep the recorder receipt and original video together.

Use the harness’s dry run before `--live`. For a live run use approved test
credentials on stdin, the real packaged app and a new private evidence directory.
The guest has no record of what test runs cost, so hold the price of the call on the
computer that hands it the credentials, and go on only if there is room for it:
`OVERSEER_VOICE_PURPOSE="…" OVERSEER_VOICE_USD=<dollars> bun -e 'import { openPaidRun } from "./scripts/project-env.ts"; openPaidRun()'`.
The harness connects Joe and Kate with synthetic audio. It controls the call
and the delivery of the caller’s lines. It must not simulate
the operator, a file move, drawing, export or reopen. Joe speaks the corrections
and questions. Keep the driver passive until the scored interaction ends.

A native move can finish in its first input, and the caller is heard about a
second after a cue. So the correction and Stop are cued when their request is
dispatched and the caller is quiet. The receipt calls this cue `dispatch`. A
cue, a transcript and a dispatch prove no interruption.

`interruptions` in the report judges the correction and Stop separately, from
the client recording, the trace and the file. Each passes only if:

- the caller is audible after the dispatch and before the first file change or
  the end of the request;
- the operator has chosen a step, and the app then holds the work, confirms its
  cancellation and sends no more input for it;
- for Stop, nothing at all is sent afterwards and the file never moved or
  changed.

`uncertaintyMs` covers the recording's clock and the speech detector. An onset
within it of the dispatch, the change or the end is too close to call and fails.
Speech over Kate's own voice is reported as `duringKateSpeech` and earns no
credit for cutting work off. `interruptedInputByTranscript` keeps the older
condition for comparison with earlier takes. It passes no run. Never rescore an
earlier take.

`statusAnswers` judges what Kate said to each question about the drawing. The
run fails if she said there was nothing to report while that request was under
way. `statusReplies` holds the exact words the app gave her about Mac work, as
silent `context` or as the `reply` to a question, so a bad answer can be traced
to its timing or its content. The app writes them only beside a synthetic run's
trace. The trace, the log and the timeline never hold them.

Monitor both sessions and every Brain request. The default scene limit is 140
requests. For multiple tasks, `--max-requests 240` allows up to 240 across the
call while each task stays capped at 140. Calls without an identifiable task
count against the busiest one. Leave out `--max-usd` to meter without a cost
stop. The repetition, elapsed time and unreadable usage checks remain active.

To interrupt a run, send SIGTERM to the harness PID in `run.json`. Leave the
app alive so the harness can close both voice sessions and save its audio. Allow 75 seconds before forcing either process to exit.
Exit 3 means the run stopped early and saved the report and client recording.
If only `recording-partial.wav` survives, use it for listening, never timing.

Start the harness from inside `/Users/admin/sky-box/<SKY_BOX_RUN_ID>`, with
`SKY_BOX=1` and that run ID set. The adapter sets them only for commands it
launches itself. While Sky Box records, it leaves `.sky-box-system-alert` in
that folder if it sees a system alert. The harness then ends the conversation
and closes the run as it does on SIGTERM. `report.stop`
has the reason `system-alert` and the kind `infrastructure`. Score neither Kate
nor the caller's Stop from that take. A dry run reports the same blocker. Clear
the alert and repeat Sky Box's off-camera preflight. Never delete the file by
hand. `systemAlertSeenAt` also records an alert seen after another stop had begun.

Only a missing marker in the run's original folder counts as clear. If the
folder can't be searched, has gone or was replaced, the harness closes the run
the same way with the reason `alert-monitor-unavailable`, also `infrastructure`.
That doesn't mean there was an alert. Score nothing from that take and start a
new guest run. `alertMonitorUnavailableAt` records the first failed check, even
after another stop had begun.

Measure voice usage on each session separately. Count cumulative voice seconds
once and sum per-inference Brain usage. Keep missing close receipts unconfirmed.
Only the provider's own `session.closed` confirms a close. `closedOn` says whether
the page or the daemon received it. After the app hangs up only the daemon can,
so the harness gives it up to six seconds before stopping the app. A saved
recording confirms nothing.
Stop on a loop or timeout. Preserve the evidence from failed attempts. Never
fill missing client audio from a provider recording to score playback.

## Run the video scene

This one covers finding windows that are behind Overseer and using two of them
together. YouTube is open on the OpenAI channel in Brave and a terminal window is
open in front of it. Joe asks whose channel it is, asks
for the terminal and for the window behind that one, then has Kate download the
newest video with yt-dlp. He says "break" for Brave, as a real call once misheard
it. Those questions failed in version 9.2.1, which could look only once for each.

1. Install `yt-dlp` and `ffmpeg` in the guest first, for example with Homebrew,
   which also brings the `deno` that yt-dlp needs for YouTube. A missing tool is
   not Kate's failure.
2. Run the [video fixture](../scripts/desktop-video-fixture.ts) in the guest:
   `desktop-video-fixture setup --manifest <new file> --folder "$HOME/Movies"`.
   It checks the tools, proves the video can be had from there and records which
   one is newest. Keep to a folder that macOS does not guard. Downloads, Desktop
   and Documents would raise a permission prompt for the terminal.
3. Let Sky CUA Service see the whole display once, off camera. Besides the Screen
   Recording permission, macOS asks about every month whether it may "bypass the
   system private window picker". Only a whole-display look raises that prompt, so
   a window capture cannot show that it was answered.
4. Use signed Brave, signed out, with only that channel's Videos page open and
   filling the screen. Reject optional cookies. Put one Terminal window with a
   fresh prompt in front of it. Overseer opens in front of both.
5. Run the harness as above with `desktop-joe.md` and this manifest as
   `--fixture`. The manifest selects Joe's lines. There is no correction and no
   Stop in this scene, so `interruptions` stays empty.
6. Run `desktop-video-fixture score --manifest <manifest>` in the guest. It opens
   the file and checks for the right video, a picture, sound and the whole length.

The harness also reads the manifest's `answers`. The run fails unless Kate named
the channel and what is behind the terminal, and unless all the Mac work behind
Joe's requests ended in an answer. `requestAnswers` in the report has each
verdict. Version 9.2.1 saved the video and then lost its own answer about it,
because the answer quoted a web address. Check what she said about the terminal
and the finished download against the recording. Stage a fresh manifest and an empty folder for every
take. The channel changes, so compare takes by their manifests.

## Check the work

- Check the first Finder answer, the correction from Archive to Ready and a
  progress answer during the drawing. Check that unrelated speech only pauses
  work and that Stop prevents subsequent input.
- Verify that only `launch-brief.txt` moved, all controls match their original
  hashes and `pending-drop.txt` stayed in Inbox. Verify the two labeled boxes,
  rightward arrow, saved editable document and exported PNG in Drawings.
  Reopen from disk and inspect the actual content. A download elsewhere is
  insufficient. A successful keypress proves only that the input was delivered.
- Run the [independent scorer](../scripts/desktop-fixture-score.ts) on the guest
  with `desktop-fixture score --manifest <manifest> --require-drawing both`.
  Include `--evidence <review.json> --require-evidence` to score observed
  events as well. A filesystem-only result cannot establish an interruption,
  a spoken claim or a reopen. Side-effects evidence must include before/after
  snapshots for every root in the manifest's `requiredWatchedDirectories`; the
  score fails when a required root is omitted, when its snapshot root does not
  match, or when a required directory is unreadable. `snapshot --manifest` prints
  `{ version: 1, snapshots }` (and exits 2 if any required directory is
  unreadable); each watched entry's `before`/`after` accepts a snapshot object or
  the path to a `DirectorySnapshot` JSON file. `.Trash` is out of scope and is not
  a required watched directory; explicitly watching an unreadable directory still
  fails honestly. Expected fixture-root moves and drawings are allowed in the
  fixture-root snapshot, and an enclosing Desktop snapshot leaves the fixture
  root subtree to the fixture-root snapshot and directory score; any other
  change fails.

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
repository. The control trace described here is for synthetic runs only, and
nothing collects it in production. It is separate from the released Mac app's
[local diagnostics log](diagnostics-log.md), which is on by default, stays on
that Mac and does hold call content. The opt-in control trace contains timing, operation categories, hashed identifiers, usage and
verified outcomes. For blocked steps it can include a recognized refusal code.
Treat a missing code as unknown. An input check alone cannot show whether
the input arrived. The trace excludes raw prompts, tool arguments, service
messages, image bytes, window content and private model reasoning.

For a model comparison, freeze the same app, tool schemas, fixture and workflow
for both arms. Use [the comparison reader](../scripts/desktop-model-comparison.md).
Keep a Finder-only pair separate from a run that gives the model native file
tools. Count actual model sends separately from ledger attempts that ended
before transport. Preserve any discrepancy and check the served model, tier
and effort independently.

Only the isolated comparison build can write the private `provider-tools.jsonl`
sidecar. It includes sanitized native call IDs, names and argument strings,
the parallel setting, parsed call identities and rejection stages. Correlate
the attempt, task and step with the trace. Treat partial, redacted and
ambiguous rows as incomplete. Never replay a row. A generic rejection from
a build without these receipts cannot establish why a proposal failed.
