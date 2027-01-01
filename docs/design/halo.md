# Halo · Overseer interface reference

The call puts the person first. Settings makes the scope of each change clear. Analysis shows the evidence behind the last turn. Keep a familiar identity and the same call controls across all three.

These are renders of the approved interactive design, captured on 23 December 2026. They are **targets**, with simulated records and preview controls. Product capabilities, permissions, names, prices, timestamps and available actions come from the running client. Never copy a demo value into a live view.

| Surface  | Phone · 393 × 852                                                                     | Tablet · 1194 × 834                                                                                        |
| -------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Call     | [Full screen](halo/call-phone.png) · [Conversation open](halo/conversation-phone.png) | [Split conversation](halo/call-tablet.png)                                                                 |
| Settings | [Voice & replies](halo/settings-phone.png) · [Voice sheet](halo/voice-phone.png)      | [Rose](halo/settings-tablet.png) · [Ivory](halo/settings-ivory.png) · [Usage & cost](halo/cost-tablet.png) |
| Analysis | [Inspector open](halo/analysis-phone.png)                                             | [Landscape](halo/analysis-tablet.png) · [834 × 1194 portrait](halo/analysis-portrait.png)                  |

![Tablet call with the conversation on the right](halo/call-tablet.png)

## Color and materials

Use [the shared theme](../../packages/ui/src/theme.css) and semantic roles throughout, including menus rendered in portals, interactive content and system controls. Rose follows dark appearance, ivory follows light. The call field stays black with a localized rose glow. Analysis uses its own OLED black and cyan palette in both appearances. A mode change ends at the edge of its surface.

Every client opens in rose, whatever the system appearance. The sun or moon switches immediately and remembers the selection on that device. Keep the control in the wide header and beside the Settings title on a phone. The `color-scheme` on the root element is the only thing that decides light or dark. Components use `light-dark()` and never read the system preference themselves.

| Role          | Rose    | Ivory   | Analysis |
| ------------- | ------- | ------- | -------- |
| Canvas        | #12111A | #FBF6F0 | #000000  |
| Panel         | #1B1924 | #F2EEE8 | #050A0D  |
| Raised        | #272230 | #FFFAF6 | #0C1A20  |
| Main text     | #F9F8FB | #28212B | #F2F7FA  |
| Secondary     | #E2DBE4 | #574853 | #C3D6DC  |
| Quiet text    | #B8AAB9 | #725F68 | #8DA8B2  |
| Divider       | #3A3341 | #DED1D2 | #22353E  |
| Strong edge   | #796073 | #B79EA8 | #41606C  |
| Accent        | #F6B6D2 | #952257 | #54E4E6  |
| On accent     | #271320 | #FFFBFA | #001315  |
| Selection     | #3E293A | #F4DCE4 | #082529  |
| Informational | #ABD4FF | #356487 | #87C8EF  |
| Caution       | #FFCA89 | #91440C | #FFCA72  |
| Failure       | #FF84A3 | #AE3452 | #FF5571  |

The normal canvases are rounded sRGB mixes of 70% #10121B with #171018 and 83% #FAF6ED with #FDF7FD. Use text or an icon alongside meaningful state colors. Reserve red for failure, denied access, recording and destructive actions. Keep cyan selective. A black background, thin edges and a single bright active path do more than a field of glowing text.

Use the bundled variable sans face, tight display tracking, tabular figures for changing numbers and a monospace face for short telemetry, times and small uppercase group labels. Keep body text in sentence case. Use the same stroke icon family throughout. Prefer spacing and thin rules over nested cards. Round ordinary controls and sheets. Reserve clipped corners and a fine grid for diagnostic paths.

| Type                               | Reference size in CSS px                        | Weight              |
| ---------------------------------- | ----------------------------------------------- | ------------------- |
| Name                               | 40 phone, 34 short, 21 compact, 43 tablet       | 650                 |
| Work caption                       | 17 phone, 13 compact, 19 tablet                 | 600                 |
| Conversation                       | 16 phone, 17 tablet, line height 1.32–1.4       | 400, emphasis 650   |
| Settings title / section / control | 31 / 20–22 / 16–17 on tablet                    | 650 / 600 / 400–600 |
| Main spend / subtotal / amount     | 50 phone or 66 wide / 34 / 22                   | 700 / 650 / 650     |
| Metadata                           | 12–14, up to 0.085em tracking on uppercase only | 450–600             |

Allow reflow and system zoom. Use 44 px minimum touch targets, visible focus, accessible names and checked or pressed states. Keep keyboard navigation, Escape, focus return, safe areas and the software keyboard in scope. Layout numbers describe the reference viewports, not fixed canvases to shrink.

## Call and conversation

- Desktop and iPad share one shell, in `packages/ui/src/halo-shell.css` and `halo-shell.tsx`. A wide desktop window is the iPad workspace. A narrow one is the phone layout. Never restyle one client on its own.
- On a wide surface, keep the same workspace at launch, during a call and after hangup. The header has the Overseer mark, Call and Settings, the real connection state, the appearance switch and Analysis. Underline the active tab. Before a call, Analysis starts one the way Start voice does and opens as soon as it connects, with a ring in place of its icon until then. If the call fails or ends first, the request goes with it.
- Before a call, keep Start voice under the portrait and the composer at the foot of the conversation. Only a connected call has an elapsed time and a running receipt. Hangup keeps the conversation visible.
- There is one conversation, on every device ([ADR 0005](../adr/0005-one-continuous-conversation.md)). The app opens at its newest message, and typing or calling goes on without a choice. Older pages load as the reader gets near them and never move what they read. A table can be edited only in the part of the conversation it came from. Work of another device shows its state and place at the end of the chat. Its questions and approvals are the same full cards as there, with their buttons and the line "Asked on …". Once another device has answered, a card says calmly what was decided and where, until the owner closes it. A card that may repeat an opened secret says only where it waits. Reset and deletion are under History in Settings, which never opens an old conversation.
- Say what the connection does, in the chat itself: loading, out of reach, offline, or waiting for an update of the computer. The connection state in the header never says something else. Never show an empty chat that could look like a loss. A message written without a connection waits above the composer, can be taken back, and goes by itself. If its files cannot be stored on the device, it says so while it waits. A half-written one is still there after a restart. Files are not, so they are named as missing, and the text goes only after the owner adds or removes them. When a table being edited can no longer be sent, the edit moves to the composer with a plain sentence. A message or call goes out only once the daemon has said where the conversation goes on. Until then the message waits and the call shows Connecting, which ends with a reason after 15 seconds.
- A phone uses this layout from launch, with or without a call. It opens on the conversation. With the drawer closed before a call, the header has the Overseer mark and Settings, and the portrait, name and Start voice fill the black field. Settings opens as a full page. There is no menu. Settings ends its section list with the app version.
- The launch screen is the black field with the rose glow. Until the server answers, show the last default persona's portrait and name.
- On a phone, start a call with the conversation drawer **closed**. Show time and cost when available, Analysis and Settings at the top. Keep the portrait, name, work status, microphone, camera and distinct red end action in the field. The bottom grip opens Conversation by tap or drag. Keep drafts and reading position. A question remains reachable without forcing the drawer open.
- Open the drawer into a compact call header and a rounded conversation sheet. Keep the microphone and end controls reachable. On a wide surface use roughly 40% for the call and 60% for conversation. A portrait tablet can place a shallow horizontal call panel above the transcript. Respect native window actions, output routing, interruption, reports, attachments and ongoing phone transfers.
- Use the active persona's display name. Every persona shows the same [portrait](../../packages/ui/src/media/kate.jpg). Do not assign their identity by voice. Center the glow on the portrait, fading all the way to black. On phones the closest-side ellipse is 102% of field width and 148% of orb height. Stops are #844668 at center, #592E49 at 40%, #321A2D at 62%, #120811 at 82%, then transparent. Wide stops are #7D4266, #56304A, #392034, #211220, #0C060B and transparent at 0/31/53/71/88/100%.
- Reference orb diameter is the smaller of 80% of width, 40% of height and 360 px on a full phone, 306 px on a landscape tablet. Use a 9% inset for the circular face. Feather its radial alpha through 1/.97/.78/.42/.1/0 at 71/77/84/91/97/100%. The live shader sits behind it, soft and diffuse with subdued flares. Allow bleed and fade the canvas radially to zero before its square edge. No hard portrait ring.
- Move the name, waves and caption together toward the controls. At 393 × 852, the name starts around y=520, the waves center around y=599 and the caption sits around y=635. Keep about 12 px of air above and below the wave canvas on phones. Reduce the offset on short screens. A two-line caption must clear the controls. Keep the portrait and controls still as words change.
- Show a single live working status. Use three irregular interleaved dotted waves, strongest in the middle, quiet diffuse ends, 24 columns × 9 rows at 30 fps with about 220 ms exponential afterglow. The canvas is 75 × 33 on phone, 81 × 36 on tablet and 57 × 26 in the compact header. Preserve phase between labels. Brighten the active label 36% toward white and back over 4.2 s. Fade the old text up 11 px over 210 ms, then at 165 ms start the next label 9 px below and settle over 300 ms. Shorten travel on wrapped lines. Preserve live task timing and terminal states. No pulse on questions, errors or completion.
- Assistant text sits directly on the left. The owner's right-aligned bubble uses #412535 with #FFD2E6 text or #F6DAE6 with #702143 text, 20/20/5/20 px corners and up to 86% width (90% phone). Each speaker has a separate message. Keep sender semantics for screen readers. Head each local day with Today, Yesterday or its date, and divide gaps of at least three hours. No repeated speaker or time labels on messages or the composer. The time of a message comes on hover and in its menu, and is always there for screen readers. Preserve rich content, compaction, approvals, retries and optional copy actions.
- A long press, a right click or **Message actions** (keyboard and screen readers) opens the menu of a message beside the finger or pointer: its time, Read aloud, an entry for each of the owner's other personas such as Read in Italian with Renata below it, Copy and, by touch, Select text. Tapping elsewhere, Escape and Back close it. While a message is read aloud, a pill at the top of the conversation shows it, with the language and the reader of a translation, and stops it. Only one message is read at a time, and none while this device is on a call. A failure or a misreading is told there with Try again. The menu is about the message as it is now, and closes if the message goes.
- A translation that is read aloud also stands directly under its message, for somebody who is handed the phone. A card with a small label, such as Italian · Renata, has the text at message size and with the formatting of a message. It appears with the first words, before the voice, and grows. It scrolls into view once, below the pill, and goes along while it grows until its beginning is at the top or the reader scrolls. Tables are translated, and code stays as it is. It stays when the voice ends, fails or is stopped, until the owner closes it, asks for another translation or leaves the chat. It can be copied. Screen readers hear it in its own language. Nothing of it becomes part of the conversation.
- An opened picture has Save and Share beside Close, and a video has them beside its title. They act on what is shown now and say how it went in a line over the picture, only once the file is written. A phone saves the original file to its gallery and shares through the system sheet. A computer saves to Downloads. macOS shares through its menu, Linux copies the picture instead. The share sheet of an iPad also saves.
- On wide screens the conversation header shows the title, Plan, search, Objectives and the phone inbox. In a drawer, search and Plan sit to the left of the grip. Objectives and the inbox sit to the right. The plan and the inbox open below the row without moving the messages.
- [Objectives](objectives/desktop.png) appears only when enabled and the owner has work to see. A dot means a question needs the owner. Open the [list](objectives/tablet.png) or follow a title under a message straight to the [detail](objectives/phone.png). **Show in chat** returns to the question in the same conversation. Back goes from detail to list, then out. These examples use invented work in the built web clients.
- What waits in the phone inbox, WhatsApp messages included, shows as a count on its button. Its contents appear only after the owner opens it. Above a closed drawer, a chip announces a new WhatsApp message and opens the inbox.
- Every pane scrolls with the same thin bar from `packages/ui/src/scrollbar.css`: a 3 px thumb on a clear track, faint at rest and stronger under the pointer. A touch screen keeps the system's own. Never style a scroll bar for one pane.
- The composer is a quiet rounded input with a bottom-aligned send action. Keep the user's attachment and task actions. The effort of Brain is set in Settings only. When the call already shows progress, do not repeat it in the transcript. Text-only work still needs feedback.

### Chat dictation

Place the microphone immediately before Send. During capture it becomes a square Stop control. Center a raised pill above the input and reserve its height at the end of the transcript. Use the three dotted thinking waves for low, middle and high microphone frequencies. Silence flattens them and stops their travel. With reduced motion, their height alone responds. Keep Cancel within the pill and the keyboard and composer still.

Stop inserts the words at the caret for editing. Send finishes dictation and submits the message. Replace the meter with a quiet transcription status, then offer retry if the recording could not be transcribed. A call takes over the microphone and leaves the words in the draft.

## Settings and cost

![Settings showing the current call beside next-session defaults](halo/settings-tablet.png)

Use a grouped navigation rail, editor and context column in roughly 20/53/27 proportions. At intermediate widths move context below the editor. On phones use a back action, section selector and one scrolling column. Preserve settings outside the reference, with groups for assistant, device and services. Keep controls near the scope and consequence of their changes.

- **Voice & replies.** Read provider capabilities. Group persona, voice, voice model, reply pacing and effort. For pacing use a segmented choice and a timing illustration when the available options fit. The Brain model, effort and speed follow the actual provider and model. A new effort applies to calls and other work from the next request. Typed chat has its own model and effort in the fields below, and each note says what its choice is for. List a model without an account as off, with the reason under its name. Under each pair of fields, name the model in use, and why if it is not the chosen one. Keep session overrides distinct from defaults. Show what is in this call and what starts next. Resuming a call retains its identity.
- **Apply immediately.** No Save defaults action. Apply a valid choice on change. Serialize revisioned writes, preserve newer intent, show errors next to the affected controls and allow retry. Never present an unconfirmed write as saved. Device preferences take effect on this device. Explicit authorization, destructive actions, drafted instructions, credentials and multi-field operations that need confirmation retain their safeguards.
- **Pickers.** Reuse the shared Radix controls with a rose selected row, checkmark and rotating chevron. Anchor a popover on wide screens and use a bottom sheet with a title, grip and close action on narrow screens. Keep selection and sample playback separate. Avoid interactive children inside listbox options. Play one local sample at a time, show elapsed progress across the available waveform width and stop on dismissal, replacement or backgrounding. A sample never selects or saves.
- **Voice previews.** Give every available voice its own Play control. Match the [six bundled samples](../../packages/ui/src/media/voices) by provider and voice ID. For other voices, first check the device cache. Only pressing Play can request a new AI sample. A new sample uses API credit. Its charge falls outside the monthly call total. Show progress during generation, then keep the compressed recording and its measured waveform on the device. Opening the picker, selecting a voice and replaying a cached clip must work without generating a sample. Keep selection available if playback fails.
- **Usage & cost.** Lead with period, total and unit. Show estimate and coverage, then subtotals, a proportional strip and selectable rows with charge detail. Hide the dividers touching a rounded selection without shifting any rows. Preserve month history, cache and token data, zero-cost subscriptions, unpriced usage and partial/error states. A current-call estimate and the monthly total are different scopes. Do not add them together.
- **Other surfaces.** Give the same hierarchy to conversation history, phone inbox and routing, device enrollment, camera and screen sharing, instructions, location, plugins, credentials, reminders and approvals. Keep the current capability and platform boundaries. An enabled device, a running sensor and a shared feed are distinct states. Keep revocation, rejection and stop controls obvious.

## Analysis

![OLED analysis with a selected denial and its evidence](halo/analysis-tablet.png)

Keep the existing call and its privacy indicators. The identity becomes a small instrument dial. Show meaningful telemetry with a prominent value, unit, source or freshness when known. A stale frame is amber. A denied operation is coral. Unknowns stay unknown. Preserve the difference between observed, omitted, simulated and withheld information.

- Wide layout uses a selectable dialogue rail (20%), central evidence (55%) and inspector (25%). Keep the selected turn, heard text and actual response together. Allow interrupted or missing replies. Trace connects recorded routing, tool execution and outcome. Memory shows provenance and inclusion. A simulation must use the existing simulation contract and be labeled accordingly. No invented probabilities, tool calls or private reasoning.
- On phones, condense metrics and scroll the turn rail horizontally. Keep evidence legible above a draggable inspector with summary, intermediate and full heights. Reference detents are 76, 270 and 466 px, capped by available space. Support tap, Arrow keys, Home, End and Escape. Keep the active item visible and the call controls accessible. Portrait tablets can move the inspector below the evidence.
- Preserve live updates, pending selection, failures, pinning, review, handoff and exit/forget behavior. Drive mode from the real controller. A visual change never authorizes a tool, changes microphone policy or persists a private trace.

## Motion and acceptance

Build both renderers with `bun run --cwd apps/android build` and `bun run --cwd apps/desktop build`. Run `node scripts/check-halo-workspace.mjs` and `node scripts/check-halo-workspace.mjs --webkit` with the corresponding Playwright browsers installed. They open the iPad, phone and desktop layouts against local fixtures, compare the header controls, go through the one conversation with a stand-in daemon and save captures under `dist/halo-qa/`. Compare launch, live call, hangup and Settings separately. A connected call in dark mode cannot verify the opening screen on a light device.

The reference mode transition spans 1.18 s. Move from portrait to dial, tint to cyan, carry the selected quote and call controls, stagger telemetry and turns, draw the evidence path, then settle the inspector. Reverse on exit. Keep audio and controls responsive. Interrupt or cancel visual work on a newer action, resize or teardown. Allow 170 ms for a popover, 240 ms for a phone picker and up to 360 ms for a settling drawer. Use a fast start and gentle landing. Reduced motion skips travel, waves and breathing without delaying a state update.

- Use the same 205 ms reveal for a page and its changed values. In Settings the rail enters from the left and the editor from the right. Delay the profile by 35 ms. On return, let the conversation follow the call by 25 ms. Selection marks glide for 195 ms. An appearance change fades in for 175 ms.
- While a progress caption is active, the listening halo uses its thinking motion. Speech and standby take precedence. Check two successive captions in a real render, including the pulse and the upward roll.
- Inspect intermediate frames as well as endpoints. Only one portrait should travel. Keep the collapsed controls out of the way, and draw the selected trace over 270 ms. When the console closes, remove private text immediately. Only empty outlines, the dial and the call controls can travel back.
- Test taps during the transition. A hidden camera, portrait or hangup control must never activate. A pressed control stays under the finger until release and dragging away cancels it. When the controls land, they work even while the portrait is still returning. Escape reverses from the current frame. Keep keyboard focus out of background navigation during inspection.

Compare the running clients with the linked captures at matching sizes, plus 320 × 568, landscape phone, 420 × 600 desktop and resizable wide desktop. Check both appearances and reduced motion. Verify long labels, burst updates, drawer drag/cancel, keyboard focus, loss of connection, provider changes, failed writes, voice preview cleanup, missing telemetry, interrupted inspection, and recovery after exit. Verify an idle, active and ended call with deterministic fixtures. Keep diagnostic and preview-only controls out of the product.
