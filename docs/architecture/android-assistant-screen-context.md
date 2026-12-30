# Android assistant screen context

An unlocked, enrolled Android phone can offer text from the activity where the user invoked Overseer. The user enables sharing in Overseer and allows it in Android. An invocation offers context for the current OpenAI call. The first screen-dependent question uses the text. A greeting or unrelated request before it follows the ordinary voice or operator route, leaves the text unread and keeps the offer in place. The offer ends when it is used, cleared or replaced, when the phone withdraws it, and with the call.

A judge decides from the words of a turn whether it is about the screen, and it can be wrong. Taking such a turn for one about something else must not cost the owner the answer. As the offer comes in, the voice is told that what the owner asks can be about the screen without their saying so, and that such a request is handed over. The verdict comes too late for that, since the voice has often begun its answer by then. Work that begins meanwhile is told that a screen is on offer which nobody has looked at, and can ask the reader itself with `look_at_phone_screen`, as often as it needs while the screen is on offer. A look by work does not use the offer up. The owner's private requests have the tool on every surface, so a question typed on a computer can be about the screen of the call on the phone. A public persona and people who call in do not have it.

An offer does not make a turn about the phone's screen. While the camera is on, or a computer screen can be looked at, the judge also names what the turn is about, and hears how much was said since the offer. A turn about the other view leaves the offer in place. If the words fit both, neither is looked at: a wrong source would give a confident wrong answer and could use up the phone's text, while the assistant can still ask. A session that takes over the call for Analysis Mode, or after it, is told of an offer that is still open.

## Capture and lifetime

Since v13.0.0, Android’s voice interaction session shows a floating panel over the current app. It starts voice directly or reuses an active call, leaving the underlying activity in place. [Calls from the assistant button](android-assistant-calls.md) says how that window and the call live on. A process-local ticket ties the focused activity’s assist callback to that invocation, whether the text arrives before or after voice is ready. The separate `ASSIST` and `VOICE_COMMAND` intents can still open `MainActivity`. Their extras cannot register a capture.

On Android 17 an upgrade from the activity-only assistant can retain the selected role with no active voice service. When this happens, the app opens assistant settings and directs the user to choose None and then Overseer again.

Only the focused activity contributes text. Extraction is limited to 256 view nodes and 8,000 bytes of UTF-8. Sensitive and editable fields, hidden nodes, and subtrees with nonidentity view transforms are excluded. The extractor ignores arbitrary app bundles, clip data and executable intents. A web origin may accompany usable text. Protected or missing content leaves the call available for voice. Pixels are outside this contract.

A label carries the state of its box or switch after a tab: `checked`, `not checked` or `state unknown`. Unknown is a value of its own and never stands for off. A label without a state says nothing about a box. The extractor turns every tab in a label into a space, so no label can pass for a state. Apps from before the states do the same and never send a tab.

- Android gives the state of its own controls and of Compose controls. A control without words of its own takes the label in the same row. If that could be more than one label, or one label could belong to several controls, the state is unknown.
- A web page's own checkbox or radio button is always unknown. Android passes on the `checked` attribute the page was written with, which does not follow a tap. A control the page builds itself with `aria-checked` has a known state.
- Android describes its platform `Switch` without class, label or position, so nothing is sent for it. `SwitchCompat` and Material switches are complete.

The daemon gives the reader each label and its state as separate fields, so a label that says "[checked]" itself is not taken for a state. A label without a state is "not reported". The reader is told what the states mean and what the text can never show, such as colors, pictures, the open tab, typed values and anything out of view (`apps/control/src/vision-lane.ts`).

The native process holds the text for at most 30 seconds from invocation, since it cannot tell whether the screen has changed. The app displays the source and offers Clear for as long as it holds the text, and withdraws the offer when it no longer does. The daemon has no time limit of its own. A new invocation supersedes the previous one. A capture cannot migrate to a different connection, provider call, thread or device. Activity restoration and process restart cannot restore a capture.

## Transient control messages

Each message carries the current `sessionId`, `connectionEpoch` and opaque `captureId`. The server derives the device identity from the authenticated control socket and checks current ownership. A read also belongs to the specific OpenAI call and voice turn.

| Message                   | Direction       | Purpose                                                                                 |
| ------------------------- | --------------- | --------------------------------------------------------------------------------------- |
| `android.screen.offer`    | Phone to daemon | Offer one capture by ID after the call is ready. Text stays on the phone.               |
| `android.screen.read`     | Daemon to phone | Request the offered capture for a screen-dependent question, with a unique `requestId`. |
| `android.screen.result`   | Phone to daemon | Return bounded text or an empty result for that request ID.                             |
| `android.screen.clear`    | Phone to daemon | Withdraw that capture and invalidate any pending answer for it.                         |
| `android.screen.consumed` | Daemon to phone | Release the capture when the read finishes or the offer ends unread.                    |

Only the tool-free reader receives screen text, as untrusted external data. Only its answer returns, to the matching voice turn or to the work that asked. A failed screen read cannot fall through to an operator with the capture. The daemon keeps the text in memory while the offer lasts, since the phone gives it once. Clear, expiry, disconnect, call end and supersession invalidate pending use. The transient frames do not participate in command replay, SQLite history, context reconstruction or telemetry. Completed spoken questions and answers retain the existing transcript policy, which excludes visual turns from later ingestion. Clear cannot retract audio already delivered.

The contract adds no permissions to desktop snapshot or attachment endpoints. Clients without the feature continue their existing voice behavior. Operator attachments still require a separate user action.
