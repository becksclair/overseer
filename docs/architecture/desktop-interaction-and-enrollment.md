# Desktop interaction, attachments, and device enrollment

This document records the current user-facing and trust-boundary contract delivered by `a33443d` and `af47302`. Voice remains Overseer's primary interaction; text, files, and device administration are supporting surfaces.

## Voice-first application shell

The main desktop and Android surfaces center the animated voice orb and expose one context-sensitive action below it to start or stop voice. Text chat is a draggable bottom drawer rather than a competing always-visible workspace. Its grip is the only visible drawer chrome while collapsed; opening it covers the voice console for the duration of the text workflow.

The drawer renders user turns as restrained right-aligned lavender bubbles, operator prose without a surrounding card, and task lifecycle events as compact labelled rows. The composer uses a textarea that grows to six lines. `Enter` submits, `Shift+Enter` inserts a newline, and a blank instruction cannot be submitted. The add and send controls use compact shadcn-scale visible geometry with touch-sized hit targets and share a bottom baseline.

Scroll ownership is explicit. Before new content is appended, the renderer records whether the transcript is within 32 CSS pixels of the bottom. Streaming content follows only while that pinned state remains true or immediately after local submission. Reading older messages preserves the viewport and reveals the jump-to-latest control.

Questions and approvals open the text drawer because their original structured content and explicit response controls remain authoritative. Voice never silently answers or approves them.

## Chat attachments

Attach up to **five files** in order. Desktop and Android stream large videos to the computer. The practical limit is free space on the disk that holds the daemon’s attachments. Each file needs an exact byte count in the protocol (at most JavaScript’s largest safe integer). There is no separate total size limit.

- **Desktop** uploads on selection and shows progress beside the filename. Electron's main process keeps local paths out of the renderer. Uploading, failed or missing files block Send, even if other files are ready. Remove them, or add them again if needed. Removing a ready file requests deletion of its upload.
- **Android** keeps the message and a persistent picker reference in the outbox. WorkManager uploads the original in 8 MiB parts and resumes from the byte count on the computer after a disconnect. The pending message names the file, shows progress and can be cancelled. Retries start at three seconds and double up to one minute if no more bytes arrive. Progress resets this delay. Opening the app or changing networks wakes the transfer. Photos and single-part files keep their place. Once a larger upload has taken five seconds, later messages can go ahead. Brain sees the file names and progress with each such message, and sees those messages again as context when the upload arrives. The upload continues in the background. The outbox sends the words and file references together when the app has a chat connection again. If Android loses access to the file, pick it again. The app still prepares photos for display as before.

**Brain** sessions accept the same files. She reads text, PDFs with text and still images. She gets an attached video by reference and uses `watch_video` to watch it in place. She can also fetch a video directly from a paired phone. Two minutes without progress ends a transfer, even if it has already run for several minutes. A message typed while she is busy waits its turn with its files. Both clients list it above the composer with a Cancel button. In a T3 session, wait for the running task first. Changing the default operator leaves the current session generation unchanged.

The daemon accepts PNG, JPEG, GIF, WebP, AVIF, HEIC, PDF, audio (WAV, MP3, Ogg, FLAC, M4A, WebM), video (MP4, WebM, Ogg, QuickTime) and UTF-8 text or source without NUL bytes (`text/plain`). It checks file signatures and uses the filename to distinguish some containers, such as `.weba` and `.ogv`. HEIC gets a JPEG beside it for display and needs macOS or, on Linux, `heif-dec`. Without it HEIC is rejected, as unrecognized binary files are.

### Delivery and retention

The authenticated `POST /v1/sessions/{sessionId}/attachments` streams bytes to the daemon's private spool. `TaskSteer` references the files by ID. In one transaction the daemon checks the client, session and connection epoch, binds the ordered files to the command and records their metadata with the submission. Android stages large files under the paired device, command and file index at `/v1/android/devices/self/uploads/{id}`. The attachment request checks the phone’s checksum and links the finished file into the spool. A new connection can claim it again. Desktop retries from the beginning. If the file is gone meanwhile, the message returns to the composer with the file marked as missing.

The daemon checks a video’s SHA-256 as it is read for watching. The model receives the file reference, duration and observations. The legacy T3 adapter names recordings and files that cannot go inline. It uploads the others in order, then calls `t3_thread_send_attachments` with the message and all file references. If delivery is uncertain, the adapter reports an indeterminate result and skips automatic resend because this call has no retry key.

The daemon checks the remaining upload against free space on each part, leaving 1 GiB for the ledger, photos and video frames. A full disk discards the partial file and returns HTTP 507. Android releases staged files after delivery or cancellation. Abandoned parts become eligible for cleanup after 48 hours without a write. Interrupted single-request uploads discard the partial file. Unbound uploads become eligible for cleanup **more than one hour after creation**. The daemon sweeps when the attachment store starts and after history deletion is finalized. There is no hourly timer. Files bound to messages stay on disk with their history. Watching them never deletes them. A temporary copy fetched from a phone for watching goes away when watching ends. Deleting the session's history removes its attachment records and the sweep removes the local files.

Older apps still use their original selection limits. To keep their conversation pages readable, the size shown in the submission event stops at 10 MiB. The database, model and downloads use the actual file size. Older daemons accept up to 10 MiB per file and 20 MiB per message. Update the daemon first to send larger files.

## Browser domain filtering for desktop awareness

`OVERSEER_SNAPSHOT_DENIED_DOMAINS` checks the host of the active top-level browser document. Content inside an embedded frame is covered by the enclosing page’s host. When **Read Selection** checks the domain policy, the selected text must come from the same browser window whose top-level document was checked.

## Enrollment QR and device management

The daemon's `--qr` interface is unchanged, but rendering is fully bundled through `qrcode@1.5.4`. With no output path it prints a UTF-8 terminal QR. `OVERSEER_ENROLLMENT_QR_OUTPUT` produces a PNG. Origin validation and discovery use the canonical `OVERSEER_INTERNET_ORIGIN`, then `OVERSEER_PUBLIC_ORIGIN`, or exactly one matching Tailscale Serve HTTPS handler; discovery ambiguity fails closed. No `qrencode` subprocess or system package is required.

The authenticated admin API exposes:

- `POST /v1/android/enrollment-qr` to issue the standard one-use five-minute payload with a generated friendly label;
- `GET /v1/android/devices` to return the strict active-device projection, newest first;
- `DELETE /v1/android/devices/{deviceId}` to revoke one selected device and close its live sockets.

All three generic management operations require the admin principal. Android keeps `GET /v1/android/devices/self` for credential validation and `DELETE /v1/android/devices/self` for authenticated self-revocation; a device credential cannot delete an arbitrary device ID.

Electron main owns the admin token and exposes only typed issue/list/revoke IPC. Voice settings opens a responsive Devices slide-over, automatically issues a QR, renders it in-process as a black-on-white data URL, shows the generated label and expiry countdown, and lists active devices with localized enrollment dates. The panel refreshes on entry, manually, and every two seconds while a QR remains active. Request sequence and panel-activation fences prevent stale responses from replacing a newer list. Closing the panel clears QR, countdown, polling, and in-flight result ownership.

On Android, use **Scan QR code** or **Enter pairing code**. The desktop’s **Settings → Paired devices → Copy pairing code** copies the same one-use JSON string encoded in the QR. Paste or type the complete string and tap **Connect**. The Android password field stays outside the WebView, excludes autofill and saved state, and clears on submit, cancel or leaving the app. Both routes use the same validation, expiration check and credential exchange. iPad uses the scanner.

On Android, **Settings → Pairing → Revoke this phone** first attempts authenticated self-revocation. If the request gets no response, a second confirmation offers to forget the computer locally. The previous computer still lists the phone until the owner removes it there. Both paths discard unsent work and old phone-line settings while keeping Android permissions and roles. Pair again with a fresh code.

Revocation uses the shared Radix AlertDialog with explicit Cancel and destructive Remove device actions. Success removes the row; failure retains it and exposes an inline error. Revocation is durable audit state rather than deletion of device history, and reconnect requires a new enrollment.

### Two addresses

A daemon can be reachable over Tailscale (`OVERSEER_PUBLIC_ORIGIN`) and at a public HTTPS address such as a Cloudflare Tunnel (`OVERSEER_INTERNET_ORIGIN=https://overseer.example.com/`). Set both, because an address that is only discovered is not passed on.

Every answer carries `X-Overseer: 1`. An answer to an enrolled device also carries `X-Overseer-Addresses`, the addresses in the order that this device should try them: public first, but Tailscale first for the phone that has the assistant's line. The Android app keeps the list beside its pairing, which stays as it is. New pairing codes name the public address.

`Addresses.java` chooses for every request and connection of the app:

- It uses the address that worked last. A change of network, a start of the app or ten minutes on one address make the next request begin with the preferred one again. Nothing is probed on a timer, and nothing that already runs is moved.
- An error answer without `X-Overseer` comes from a proxy, so the address counts as unreachable, also when it is the only one. An error from the daemon itself is the answer. Until a daemon has signed one answer the app takes every error as its own, because earlier versions do not sign.
- A request that only reads is repeated at the next address. Any other is repeated only if it cannot have arrived. If it may have, it fails, and the next request starts at the other address.

A plugin sign-in started on any device returns the browser to the public address, so it finishes with Tailscale off. If the provider refuses to register that address, or the plugin declares its own client, the sign-in returns to the Tailscale address as before, and the phone needs Tailscale to finish it. Accounts that are already connected keep their client and renew with it. Their next sign-in registers a new client at the current address and replaces the old one once it succeeds.

The control connection of a call on the assistant's line is opened again when it is lost, and the phone says with `callUnderway: 1` that its call goes on. The daemon refuses that if it no longer has the call, and the assistant's part of it then ends on the phone as well.

## Shared presentation controls

Desktop and its floating voice bubble use T3’s Apple system font stack with bundled Inter Variable as a fallback. Android bundles DM Sans. Application text uses regular weight and controls use medium weight. Native application selects remain the value/event compatibility surface, while the shared DOM enhancer renders Radix Select triggers and portals, mirrors programmatic changes, and retargets wrapping labels to the visible trigger. Shared buttons, menus, selects, and AlertDialog use Overseer's semantic violet, neutral, focus, border, and destructive tokens.

## Verification

The completed change passed `bun run check` with 424 tests, the full workspace build, the native Android debug APK build, and `git diff --check`. Focused coverage exercises QR rendering, strict protocol responses, admin/device authorization, attachment validation and binding, exact OpenCode file parts, drawer/composer behavior, polling cleanup and response ordering, label activation, Inter defaults, and the device confirmation flow. The 520 × 720 and 420 × 600 voice-first drawer captures are recorded in [`design-qa.md`](../../design-qa.md); a fresh device-panel/dialog visual capture remains a separate visual-evidence task and is not claimed by those earlier images.
