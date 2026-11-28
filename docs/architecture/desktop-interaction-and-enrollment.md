# Desktop interaction, attachments, and device enrollment

This document records the current user-facing and trust-boundary contract delivered by `a33443d` and `af47302`. Voice remains Overseer's primary interaction; text, files, and device administration are supporting surfaces.

## Voice-first application shell

The main desktop and Android surfaces center the animated voice orb and expose one context-sensitive action below it to start or stop voice. Text chat is a draggable bottom drawer rather than a competing always-visible workspace. Its grip is the only visible drawer chrome while collapsed; opening it covers the voice console for the duration of the text workflow.

The drawer renders user turns as restrained right-aligned lavender bubbles, operator prose without a surrounding card, and task lifecycle events as compact labelled rows. The composer uses a textarea that grows to six lines. `Enter` submits, `Shift+Enter` inserts a newline, and a blank instruction cannot be submitted. The add and send controls use compact shadcn-scale visible geometry with touch-sized hit targets and share a bottom baseline.

Scroll ownership is explicit. Before new content is appended, the renderer records whether the transcript is within 32 CSS pixels of the bottom. Streaming content follows only while that pinned state remains true or immediately after local submission. Reading older messages preserves the viewport and reveals the jump-to-latest control.

Questions and approvals open the text drawer because their original structured content and explicit response controls remain authoritative. Voice never silently answers or approves them.

## Desktop attachment contract

Attachments are desktop-only and accompany one non-empty typed instruction. A submission may include at most five files, 10 MiB each and 20 MiB combined. Accepted content is PNG, JPEG, WebP, PDF, or valid UTF-8 text/source content normalized to `text/plain`; other binary content is rejected.

Electron main owns the native picker and upload. The sandboxed renderer sees names, sizes, opaque IDs, and uploading/ready/failed state, but never a host path. Removing an unsubmitted ready file calls the authenticated delete endpoint. The composer retains its draft and attachment state until durable `TaskSteer` admission succeeds.

`POST /v1/sessions/{sessionId}/attachments` streams bytes through the authenticated live connection fence without increasing the 512 KiB control-message ceiling. The daemon writes a restrictive private temporary file, validates size and content, computes SHA-256, and atomically promotes it into the private spool under an opaque ID. Ownership is fenced by client, session, and connection epoch.

Task admission validates the ordered attachment IDs and transactionally binds them to the command. The durable authoritative submission event includes bounded `AttachmentMetadata`, allowing replay without host paths. Dispatch resolves the admitted bytes, verifies integrity again, and appends ordered OpenCode file parts as daemon-generated `data:` URLs after the text and any transcript-tail part. Missing, corrupt, cross-owner, or unready content fails closed before `promptAsync`.

Unbound uploads are removed when explicitly discarded or after one hour of inactivity. Admitted bytes remain until the task is terminal and are then retained for a 24-hour recovery grace before purge. History deletion removes remaining session blobs. Reuse requires choosing the file again.

## Browser domain filtering for desktop awareness

`OVERSEER_SNAPSHOT_DENIED_DOMAINS` checks the host of the active top-level browser document. Content inside an embedded frame is covered by the enclosing page’s host. When **Read Selection** checks the domain policy, the selected text must come from the same browser window whose top-level document was checked.

## Enrollment QR and device management

The daemon's `--qr` interface is unchanged, but rendering is fully bundled through `qrcode@1.5.4`. With no output path it prints a UTF-8 terminal QR. `OVERSEER_ENROLLMENT_QR_OUTPUT` produces a PNG. Origin validation and discovery use the canonical `OVERSEER_PUBLIC_ORIGIN` or exactly one matching Tailscale Serve HTTPS handler; discovery ambiguity fails closed. No `qrencode` subprocess or system package is required.

The authenticated admin API exposes:

- `POST /v1/android/enrollment-qr` to issue the standard one-use five-minute payload with a generated friendly label;
- `GET /v1/android/devices` to return the strict active-device projection, newest first;
- `DELETE /v1/android/devices/{deviceId}` to revoke one selected device and close its live sockets.

All three generic management operations require the admin principal. Android keeps `GET /v1/android/devices/self` for credential validation and `DELETE /v1/android/devices/self` for authenticated self-revocation; a device credential cannot delete an arbitrary device ID.

Electron main owns the admin token and exposes only typed issue/list/revoke IPC. Voice settings opens a responsive Devices slide-over, automatically issues a QR, renders it in-process as a black-on-white data URL, shows the generated label and expiry countdown, and lists active devices with localized enrollment dates. The panel refreshes on entry, manually, and every two seconds while a QR remains active. Request sequence and panel-activation fences prevent stale responses from replacing a newer list. Closing the panel clears QR, countdown, polling, and in-flight result ownership.

Revocation uses the shared Radix AlertDialog with explicit Cancel and destructive Remove device actions. Success removes the row; failure retains it and exposes an inline error. Revocation is durable audit state rather than deletion of device history, and reconnect requires a new enrollment.

## Shared presentation controls

Desktop and its floating voice bubble use T3’s Apple system font stack with bundled Inter Variable as a fallback. Android bundles DM Sans. Application text uses regular weight and controls use medium weight. Native application selects remain the value/event compatibility surface, while the shared DOM enhancer renders Radix Select triggers and portals, mirrors programmatic changes, and retargets wrapping labels to the visible trigger. Shared buttons, menus, selects, and AlertDialog use Overseer's semantic violet, neutral, focus, border, and destructive tokens.

## Verification

The completed change passed `bun run check` with 424 tests, the full workspace build, the native Android debug APK build, and `git diff --check`. Focused coverage exercises QR rendering, strict protocol responses, admin/device authorization, attachment validation and binding, exact OpenCode file parts, drawer/composer behavior, polling cleanup and response ordering, label activation, Inter defaults, and the device confirmation flow. The 520 × 720 and 420 × 600 voice-first drawer captures are recorded in [`design-qa.md`](../../design-qa.md); a fresh device-panel/dialog visual capture remains a separate visual-evidence task and is not claimed by those earlier images.
