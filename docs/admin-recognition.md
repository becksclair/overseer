# ADMIN in a video call

Use Settings → Camera to enroll one owner on the desktop. The existing local model directory is
`~/.overseer/models` with `face_landmarker.task`, which only enrollment uses, and
`face_recognition_sface_2021dec.onnx`. The desktop app brings its own face finder (YuNet) and head
follower (ViTTrack) from the OpenCV model zoo in `apps/desktop/assets`, with their licenses.
Paired Android and iPad calls require the owner's opt-in to share the profile with their devices. The
service keeps that copy in `shared-owner-face.json` beside its ledger, on whichever computer it runs.
Start a call and turn on a camera. On desktop choose Device or share a video feed in Cam Kontrol.
Only the local preview gets the yellow ADMIN reticle. Its shape is measured from Person of Interest and is the same
on desktop, Android and iPad. On desktop every other face gets a white one without a label: somebody is there, and it is
not known who. It appears with the second picture that shows the face, turns yellow when the owner matches and is only
drawn. Nobody is compared or followed because of it. A match is visual context for this frame. It grants no
authority, does not identify a speaker and makes no claim about later frames.

The desktop detector reserves one overflow slot above the existing 32-face hint protocol. The mobile
detectors preserve the observed count. Above the protocol limit the preview clears rather than
choosing among a truncated list. Fresh, separated SFace scores must meet the existing 0.42 threshold
and 0.05 margin. On desktop a mark that starts, or goes on after the head was out of sight, needs
0.50. When the owner is there, they match better than anyone else. When they are not, only the
threshold keeps a guest from getting the mark. Any overlap involving the target, discontinuity,
camera change, revoked grant or 250 ms without a fresh frame clears the mark. A fresh verification
can reacquire. The drawing never feeds the video sender, frame sampler or inspection path.

Groups need two consecutive localizations before a match can be carried forward. The earlier frame
supplies motion history. If continuing that motion and comparing overlap point to different faces,
the track clears. A pending match cannot cross a gap with no usable history. On desktop the next
check for a matched face starts up to one group sampling gap before the 500 ms interval ends.
This keeps a slow renewal from overrunning the previous verification. A non-match retains the
500 ms interval. Mobile crop scheduling stays native.

## Following one head on the desktop

A dark picture is brightened before the face finder and the comparison see it: fully up to a mean
brightness of 40 of 255, less up to 60, not at all from there. This happens on the way to the models
only, so the call and the screen show the picture as it is. On recordings from a real PIXY
in a dark room it more than doubled the pictures with a face in them (16 to 35 of 45) and raised
matches from 45 to 57 of 65 where there was a little more light. In the darkest place a face is found
but never matches, whatever cropping, brightening or averaging was tried, so it does not get the mark.

A matched owner who is alone in the picture is followed by their looks. From the matched picture on,
ViTTrack finds the same head in every picture, in parallel with the face finder. While a face is
found on that head, the face sets the position and size, because a hand next to the head can pull
the head follower along. When the face of someone who sits still gets covered, the mark holds its
place and size until the head has moved about half a face away. That distance shrinks over time. It
comes back to that place when the arm hid the whole head for up to 1.5 s. When someone moves or
turns away, the head takes over at once. Changes between the two fade in. This keeps the mark
through fast moves, with the face turned away and with the back turned. The rules above for groups
stay as they are, and Android and iPad do not follow heads.

Nobody can take the place of a head that is followed from picture to picture, so its face is
compared less often. Anything unusual brings the normal pace back:

| Situation                                                                         | Next comparison after the last |
| --------------------------------------------------------------------------------- | ------------------------------ |
| Alone and followed without a break                                                | About 2 s                      |
| The head jumped or changed size at once, or it or its face was gone for a picture | 500 ms                         |
| A comparison failed                                                               | 500 ms, until one matches      |
| The camera follow waits for a fresh match                                         | 500 ms                         |
| Back after 250 ms or more out of sight                                            | About 170 ms                   |

A wrong person who somehow took over unnoticed would keep the mark for about four seconds.

| What happens                               | The mark                                                      |
| ------------------------------------------ | ------------------------------------------------------------- |
| An arm or a hand covers the face           | Holds still                                                   |
| No face on the head, or one turned too far | Stays, 10 s without a face or 60 s turned                     |
| The face turns away in plain sight         | Glides up or down onto it. Who it is goes by the head         |
| Three comparisons in a row fail            | Stays and dims                                                |
| Five in a row fail                         | Clears                                                        |
| The head is out of sight                   | Waits dimmed for 3 s, then clears                             |
| The head left over the top of the picture  | The same, and only a face brings it back, not a neck or chest |
| Somebody is there again                    | Goes on if it was under 250 ms and the box overlaps enough    |
| Anyone else who shows up there             | Stays dimmed until a match, clears after five failures or 3 s |
| A face shows up that is not on this head   | Clears until a new match                                      |
| No fresh picture                           | Stays for 1 s, then clears                                    |

The model gets no new claim about who it sees until a comparison matches again. The camera only
gets places where the owner is really in sight. It holds its position while the face is covered, the
mark is dimmed or the head is out of sight. The drawing smooths the position and size. The camera
gets the values without that smoothing.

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

## Following the owner with a shared PIXY

On desktop, a camera shared from Cam Kontrol keeps the owner in view during a call. It is on by default.
Settings → Camera → "Keep me in view with a shared PIXY" turns it off on this computer.
The Follow button on the preview stops it, or starts it again, for the current call.

A match says where the owner's face is. It never says who is speaking and grants no authority.
Movement needs all of these:

- Cam Kontrol reports `can_follow` for the share this call is using.
- The Cam Kontrol plugin is enabled, its permission tier allows `camera_nudge` without asking, and its
  sign-in includes `camera.control`. The desktop asks the daemon (`GET /v1/camera/control`) at the start
  and every 10 seconds while it follows.
- ADMIN is verified on a frame taken after the camera was found free.
- A lease from Cam Kontrol, which every movement renews and which expires by itself.

Share ids, leases and angles stay in the main process (`camera-follow.ts`). The page sends only the
face box and its times, and until the owner is found also how many faces each checked picture had.
`owner-follow.ts` turns those into motor angles.

Native Tracking stays on until the match or until a search starts. Cam Kontrol then switches to
Standard, confirms the mode and gives out the lease.

| What happens                                                                      | The camera                                                                                                                                       | Following                                                                                 |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| The match is lost                                                                 | Holds its position. If the face was leaving the picture at speed, it first finishes that move: at most 12° sideways and 24° up or down, in 0.9 s | Continues with the next match, after a short round nearby if they left the picture        |
| A temporary inspection                                                            | Belongs to the inspection until it has restored the view                                                                                         | Continues after a new match                                                               |
| Quick Stop, manual control, or the head moves unexpectedly                        | Stays as it is                                                                                                                                   | Off for the rest of the call, also after a camera restart, until the owner presses Follow |
| The call ends normally                                                            | Returns to Tracking if that was on before, nothing interrupted following and permission still stands                                             | Ends                                                                                      |
| The call fails, the share, permission or connection is lost, or the lease expires | Stays in Standard                                                                                                                                | Needs a new check and a new match                                                         |

### When the owner leaves the picture during a call

A face that was at the edge, or leaving fast, when the match was lost starts a short round after 1 s,
or after 2.5 s with a face in view. The head looks 25° further the way they went, then where they sat,
then to both sides of that, further out in steps when zoomed in. "Where they sat" is where the head last rested for 3 s with the owner in
sight. One good match goes on with following. Without one the round takes 4 to 14 s. The head then
waits where they sat, and looks around again only after it has seen and lost them again.

The rules of the search below apply: no picture leaves the computer, and everything that ends
following ends the round. A face that is covered, turned away or lost in the middle of the picture
starts no round, and the head holds its position.

A tilted face fails its comparisons. While the same head is followed without a break, the camera goes
on for 1.5 s after the third failure in a row. That needs somebody who is alone in the picture.

### Looking around at the start of a call

The camera looks around for its owner when nobody was in view for 1 s after it came on, or nobody matched for 3 s with
a face in view. That happens once per call, not again when the camera restarts, and once more each time
the owner presses Follow. The limits are in `owner-search.ts`.

- It first turns past every view without a stop, which takes about 25 s for the whole room at 1x zoom. A
  turning camera sees a face as well as a still one: in recordings from a real PIXY it found the
  owner's face in 97 % of the pictures, both at rest and at more than 20° a second.
- It starts where the owner was last found, or straight ahead without such a place. There and up to
  45° to each side it looks up and down before it goes on. Then it goes around the room, at sitting
  height first and 25° higher after that. It keeps to ±145° sideways and -10° to 35° up, at most 60° a
  second. About 20° right behind the camera stay out of sight.
- Where it passes a face it stops, at the nearest of those views, and compares it for up to 1.5 s. It
  judges only pictures taken after the motors came to rest. Every face gets one such stop.
- In a dark picture (mean brightness under 60 of 255) a face that is too faint to compare also earns
  that stop. It never gets the mark and is never followed.
- After that it stops at each view in turn, about 0.3 s when it is empty, for a face that was turned
  away or blurred before.
- It turns towards a face itself only when that face has matched, or when the top or bottom of the
  picture cuts it off, because half a face hardly ever matches. It then looks at it once as a whole.
- A match while the head is turning does not count, but the head turns back to look there properly.
- Two separate matches end the search, both good enough to give someone the mark. Following then goes
  on with the same lease.
- A round without a match takes just under 60 s. The camera then returns to where it was, and to
  Tracking if that was on. A match still starts following after that. The time runs out before the
  second time around is finished, sooner the more the picture is zoomed in.
- Something in the way can stop the head, like a cable. The search then looks around from that place, leaves
  out the views behind it and goes on. Following does the same and keeps to the side it can reach.
- Everything that ends following ends a search too, wherever the camera points. A hand counts as manual
  control when it takes the head back from where it was, holds it against both directions or where it
  had passed before, or turns it faster than its motors can. A real head stayed under 75° a second.
- Somebody who has their back turned each time the camera comes by is missed until they press Follow. A face also needs about 43 pixels of width in the picture. Someone 4.5 m away has 23.

No picture taken during a search leaves the computer: not to the voice model, not to the daemon. The
main process marks every one as held, also when it arrives later, and sends no identity hints. The
preview stands still for the same reason, and the mark waits for the next picture it shows. `POST /v1/sessions/:id/camera/searching` keeps the camera
session open meanwhile, and the voice model is told that no picture arrives. The last known place is
two angles in `camera-last-place.json` in the app's data folder. Deleting the face profile deletes it.

The camera rests while a seated person sways within about 5° and only then brings them back to the
middle of that sway. Someone who stands up or walks off gets a smaller zone and a faster response.
Someone who moves slowly is followed without stops until they are still again. Turning the head does
not count as moving. Movement blurs a face before it reaches the edge, so a lost face counts as
leaving when its speed would take it out of the picture within a quarter of a second. A face that
flickers keeps its speed. People lean forward before they stand up, so the camera lets a face that
goes down fast get about 9° below the middle before it follows.

Run `bun test packages/camera-vision/src/owner-follow.test.ts packages/camera-vision/src/owner-search.test.ts
apps/desktop/src/camera-follow.test.ts apps/desktop/src/camera-host.test.ts`. They use a simulated PIXY with the measured motor response, a
simulated person and a stand-in for Cam Kontrol. No hardware moves.

Measured with v15.5.0 on the owner's recordings, with the app's own recognition: at a stop with the face
in view, all 138 starts were confirmed, half of them within 0.8 s and 95% within 1.1 s. With simulated
motors and black around the recorded picture, 21 of 24 searches found the owner, half of them within 4.3 s
and the slowest in 12.6 s. The other three reached the view while the owner's back was turned. Real motors
have not been measured in a search yet.
