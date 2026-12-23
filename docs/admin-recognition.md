# ADMIN in a video call

Use Settings → Camera to enroll one owner on the desktop. The existing local model directory is
`~/.overseer/models` with `face_landmarker.task` and `face_recognition_sface_2021dec.onnx`.
Paired Android and iPad calls require the owner's existing opt-in to share the profile with that device.
Start a call and turn on a camera. On desktop choose Device or share a video feed in Cam Kontrol.
Only the local preview gets the yellow ADMIN reticle. Its shape is measured from Person of Interest and is the same
on desktop, Android and iPad. A match is visual context for this frame. It grants no
authority, does not identify a speaker and makes no claim about later frames.

The desktop detector reserves one overflow slot above the existing 32-face hint protocol.
The mobile detectors preserve the observed count. Above the protocol limit the preview clears
rather than choosing among a truncated list. Fresh, separated SFace scores must meet the existing
0.42 threshold and 0.05 margin. Any overlap involving the target, discontinuity, camera change,
revoked grant or 250 ms without a fresh frame clears the mark. A fresh verification can reacquire.
The drawing never feeds the video sender, frame sampler or inspection path.

Groups need two consecutive localizations before a match can be carried forward. The earlier frame
supplies motion history. If continuing that motion and comparing overlap point to different faces,
the track clears. A pending match cannot cross a gap with no usable history. On desktop the next
check for a matched face starts up to one group sampling gap before the 500 ms interval ends.
This keeps a slow renewal from overrunning the previous verification. A non-match retains the
500 ms interval. Mobile crop scheduling stays native.

## Synthetic checks

- Run `bun test packages/camera-vision/src/owner-track.test.ts spikes/admin-follow.test.ts`
  and `bun run spikes/admin-follow.ts`. All timing inputs and positions in this replay are invented.
  It cannot access hardware. It runs both axis directions, two zoom factors, changes of direction,
  crossing, absence, delayed feedback and stale inputs. A wrong association or stale command is a failure.
- Run `~/.agents/skills/sky-box/scripts/sky-box test -- --camera --admin` on a desktop with the
  two local models. The disposable guest uses generated video, known synthetic locations, real
  MediaPipe workload and SFace, a test-only in-memory reference, and VP8 encoding with discarded output.
  The call peer is simulated. Add `--admin-30fps` for 30 fps instead of 10. Inspect `test-results/admin.json` and the two ADMIN screenshots.
  Subtract adjacent cumulative CPU seconds and divide by elapsed seconds for CPU cores.
  Subtract baseline from enabled load. Compare decoded, encoded and dropped frame deltas.
  Overlay time runs from the track timestamp to the drawing request. The direct reader uses the
  shortest observed offset from the video track clock. It keeps reading when a hidden window stops
  presenting frames. Group checks use up to three local workers. A single missing result rejects
  the group. These timings exclude sensor delay and display scan-out. This exercise cannot establish
  recognition accuracy or physical motion latency.
- Run `apps/android/ios/Tests/test-owner-track-view.sh` on macOS with an iPad simulator, or pass its
  Xcode destination as the first argument. Run the Android `OwnerTrackViewTest` instrumentation
  class on an emulator. Native render and geometry tests use generated boxes. Physical device heat, sustained battery draw
  and real enrollment robustness require a separate authorized session.

## One supervised PIXY session, approximately ten minutes

Ask for permission immediately before using any live camera, filming or moving the head.
Use Bex alone, no microphone, no recording and no retained face data. Use a removable background
grid to measure displacement. Keep the hardware controls within reach. Stop immediately on request,
manual input, unexpected motion, share loss, revoked authorization or a privacy change. Never search
for a lost face or recenter automatically. Only retain aggregate timings and non-biometric errors.

1. **Takeover, three minutes.** On each host check an authorized PIXY share and current zoom.
   From center, off-center and near a safe limit, compare position readback to grid displacement.
   Repeat native Tracking → Standard → Tracking. Time acknowledgement and readback. Record unintended
   displacement, drift, restoration failures and interruption behavior. Use `summarizeTakeovers`
   for each axis and zoom, with positions in frame units and times in milliseconds. Reject automatic takeover on
   any uncommanded jump or if position error exceeds the measured framing dead zone.
2. **Response, four minutes.** Compare native Tracking and individual bounded manual corrections
   on the same lateral path, reversal and stop. Repeat at two zooms in normal, Night and SR.
   Use one monotonic time base for capture, processing, delivery, verified result, command, first
   motion and settled feedback. Feed numeric samples to `summarize` in the replay harness.
   Measure median, p95 and worst stage latency, correction frequency, signed overshoot, residual error
   and settling time. Reject hunting, stale corrections or movement after cancellation. Derive gains,
   dead zone, age limit and minimum correction interval only from these measurements.
3. **Recognition, three minutes.** Compare frontal, profile, walking, varied light, partial cover,
   exit and return. Minimize to the bubble and restore. Measure acquisition and reacquisition, jitter,
   false losses, CPU/GPU, encoder drops and preview lag. Initial p95 goals are 750 ms warm acquisition
   and 100 ms visible lag. Any false transfer, interruption on minimize or mark beyond 250 ms is a failure.
   Keep crossings and groups synthetic. Defer sustained thermal tests to a separate opt-in.

## Movement remains deferred

A later controller needs an advertised capability, a live matching share, camera control permission,
a usable position and an expiring local lease. Default on for supported cameras with a persistent
Settings off switch. Leave Tracking alone until a verified match. Confirm Standard mode before
moving. A temporary inspection owns the camera until restoration settles and a fresh match arrives.
Loss holds position. Quick Stop and manual takeover cancel the lease for the rest of the call, including
camera restarts. Explicit Resume starts a new ownership period from the then-current mode after a new match.
Only normal call end with uninterrupted ownership may restore previously active native Tracking.
Read the mode back before releasing the share. Never restore on Stop, manual takeover, privacy loss,
expiry, disconnection or abnormal termination. No automatic movement is included in this release.
