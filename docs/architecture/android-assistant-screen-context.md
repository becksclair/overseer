# Android assistant screen context

On 2 January 2027 the owner chose to share the last screen for the call. Sharing is on by default. Android’s digital assistant settings and, from Android 17, screen context permission control what the assistant receives. The app offers setup once alongside the other phone permissions.

An unlocked press starts or reuses the call and takes a snapshot. The panel and the app show the source, capture time and Clear. A different screen replaces it. Hiding the panel, asking another question or moving the same call into the app keeps it. Clear, disabling sharing, ending the call or losing the process discards it. A locked press only starts voice after unlock.

## Capture

Android supplies a screenshot and the focused activity’s assist structure independently. The phone encodes the full-size picture as JPEG. If Android withholds one part, the other still works. Android blanks protected windows. An assist-blocked window is marked in the result so the assistant can explain it. Each window, including a dialog, contributes its own visible text, fields and controls. A box or switch carries its state after a tab. An ambiguous label or a web checkbox whose initial state may have changed has unknown state. A label itself cannot supply the tab. A web origin may accompany the text.

The voice judge distinguishes questions about the phone from questions about a computer or camera. Questions about the phone go to the owner's Brain. It can also use `look_at_phone_screen` from private work on any device, including a typed follow-up. Screen contents are untrusted evidence. Public personas and outside callers have no such tool.

## Transport

The phone offers an opaque capture ID on the authenticated Android control socket once the call is ready. The daemon checks the session and connection epoch. The first look sends `android.screen.read` with a request ID and a request for the picture. The matching `android.screen.result` includes the capture time, text and, if requested and available, the picture. An older phone can still reply with just text. The daemon reuses the result for further questions. A new connection can receive a new offer only for the same running call. The daemon discards an old offer on replacement or disconnect. A clear withdraws the offer and ends pending reads. The phone recognizes `android.screen.consumed` from an older daemon too.

Raw screen contents stay out of the replayable command stream and the saved Brain tool receipt. Clearing the screen cannot retract information already used for an answer.
