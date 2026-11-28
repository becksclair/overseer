# Desktop Vision & macOS Capture Gates — 2026-11-27

Phase 0 technical gate measurements for Overseer's macOS desktop visual integration (SnapShots, tool-free fast-vision lane, GPT-Live commentary delivery, and macOS signing/packaging).

## Gate 0.1 — Tool-Free Vision Latency, Model Default, Live Commentary & Purge

Script: [spikes/desktop-vision-gate.ts](../../spikes/desktop-vision-gate.ts) (`bun run spikes/desktop-vision-gate.ts`).

### 1. Tool-free Responses multimodal benchmark (`store: false`, `tools: []`)

Four synthetic 640x400 Mac window fixtures (`ui-layout`, `terminal-error`, `code-diff`, `dense-dashboard`) with the scored text rendered directly into the PNG pixels were run in both `pixels-only` and `pixels+ax` (fenced visible accessibility text) modes against OpenAI's Responses API (`detail: "low"`, `max_output_tokens: 160`, `reasoning: { effort: "low" }` on GPT-5/6 models), with latency measured after reading and parsing the complete JSON response body:

| Model           | OK  | p50 (ms) | p95 (ms) | Pixels-Only Token Match | Pixels + AX Token Match |
| --------------- | --- | -------: | -------: | ----------------------- | ----------------------- |
| `gpt-4.1-mini`  | 8/8 |    1,089 |    3,538 | 9/9                     | 9/9                     |
| `gpt-5.4-mini`  | 8/8 |    1,002 |    1,238 | 8/9                     | 9/9                     |
| `gpt-6-luna`    | 8/8 |      882 |      996 | 9/9                     | 9/9                     |
| `gpt-6.1-terra` | 8/8 |    1,248 |    1,740 | 9/9                     | 9/9                     |

- **Selected config-driven default:** `gpt-6-luna` (lowest p50 at 882 ms and lowest p95 at 996 ms, 9/9 on both pixels-only and pixels+AX, already used for Overseer's Decisions API, configurable via `OVERSEER_VISION_MODEL`).
- **AX grounding impact:** With legible text rendered into the 640x400 fixtures, `gpt-6-luna` scored 9/9 on pixels-only and 9/9 on pixels+AX, while `gpt-5.4-mini` improved from 8/9 to 9/9 with AX context without a latency penalty. Bounded visible-only AX text remains useful as supplementary grounding for tiny or dense UI copy at `detail: "low"`.
- **Expected conversational latency (unvalidated end-to-end):** ~0.9–1.0 s vision inference plus ~1.0 s to first `session.output_transcript.delta` suggests ~2.0–2.5 s from end-of-question to first spoken word when capture runs eagerly on gesture press; audible WebRTC playback latency itself is not measured by this probe and remains unvalidated until measured on a live audio call.

### 2. GPT-Live `session.commentary.append` probe (`gpt-live-1.1`)

Probed over primary WebSocket (`wss://api.openai.com/v1/live/sessions`, `delegation: { type: "client", acknowledgement_delay_ms: 600 }`). Latency below measures arrival of the first non-empty `session.output_transcript.delta` fragment, not client audible playback:

| Path                                                | Acked               | Ack Latency | First Transcript Delta | Observed Transcript                                          |
| --------------------------------------------------- | ------------------- | ----------: | ---------------------: | ------------------------------------------------------------ |
| Live `delegation_id` (`item_EouRJN94Jc2brXaDbYAhg`) | Yes                 |      772 ms |                 977 ms | _"It’s a TypeScript error TS2345 in service.ts on line 419"_ |
| Unsolicited `delegation_id: null`                   | Yes (`error: null`) |      882 ms |               1,108 ms | _"Also, the Billing Worker panel just returned a 503."_      |

- **Decision:** Both `delegation_id` and `delegation_id: null` commentary paths are confirmed working on `gpt-live-1.1`. Phase 1a closes a live `delegation_id` when Live emits one and cleanly falls back to `delegation_id: null` when Live does not, and Phase 3 idle-beat nudges can rely on `delegation_id: null` after an explicit quiet window.
- **Armed-turn window parameter:** Set the default capture-armed window to `20_000 ms` (configurable in tests) to cover gesture-then-speak and mid-sentence-gesture cadence without leaving stale arms open.

### 3. Ephemeral temp-PNG purge check

Verified `verifyTempPngPurge`: temp PNG created with mode `0600` (`fileMode` checked), `5,533` bytes read into memory, and unlinked in `try/finally` (`tempFileRemovedAfterRead: true`).

---

## Gate 0.2 — macOS Signing, Native AX Packaging & TCC Persistence

Script: [spikes/mac-snapshot-gate.ts](../../spikes/mac-snapshot-gate.ts) (`bun run spikes/mac-snapshot-gate.ts --publishable`).

### Observed results

- **Native Swift helper compilation & runtime:** Compiled via `xcrun swiftc -O -target arm64-apple-macos13.0` (matching `scripts/build-desktop.ts`'s existing `mac-location` toolchain) in **2,710 ms**; runtime probe (`CGPreflightScreenCaptureAccess`, `AXIsProcessTrusted`, `NSWorkspace.frontmostApplication`, `CGWindowListCopyWindowInfo` layer-0 enumeration) completed in **49 ms**.
- **Consecutive publishable builds (`Overseer Personal Release`):**
  - `strictVerify1: true`, `strictVerify2: true` (`codesign --verify --deep --strict`).
  - `designatedRequirementMatch: true`:
    `designated => identifier "com.heliasar.overseer" and certificate leaf = H"4989dd8693ba7b0c084579b424100e0b49913378"`
  - A designated requirement that is identical across rebuilds means TCC Screen Recording and Accessibility grants should persist across `release:mac --publishable` updates (inferred from the requirement; grant persistence itself was not exercised). Because the requirement pins the leaf certificate, rotating the `Overseer Personal Release` certificate will reset those grants.

### Packaging & TCC ownership decision

- **Chosen path:** Build a single compiled Swift Mach-O helper (`apps/desktop/native/mac-snapshot/SnapShot.swift`) placed inside `Overseer.app/Contents/MacOS/overseer-snapshot` (not a separate `.app` bundle) and signed by `build-mac-app.ts`'s existing `codesign --force --deep`.
- **Why Swift over staging `@crowecawcaw/xa11y`:** `scripts/build-desktop.ts` bundles Electron main into a single `dist/main.cjs` and `build-mac-app.ts` ships no `node_modules/` directory. A single compiled Swift executable needs zero native npm addon staging, ran in ~50 ms standalone (attribution to `Overseer.app`'s TCC identity once placed in the bundle is expected but not yet measured; the existing location helper ships as a separate `Overseer Location.app`), directly accesses `CGWindowListCopyWindowInfo`, `AXUIElement` (for same-PID visible-only AX pruning and Phase 1b `AXSelectedText`), `NSEvent.mouseLocation` / `NSScreen` multi-display scale factors, and `/usr/sbin/screencapture -l <windowId>` with `try/finally` temp PNG deletion.
