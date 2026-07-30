# Android session lifecycle acceptance

Android mirrors the committed desktop Session Library & Lifecycle contract for sessions owned by the authenticated enrolled device. It does not expose or mutate another Android device's or desktop client's sessions.

## User contract

- Explicit Resume selects the exact recorded session and active OpenCode generation.
- Confirmed Reset rotates an idle session to a verified empty generation, advances its context boundary, and clears that session's local replay state only after the new binding is published.
- Confirmed Delete and Delete all freeze every current/prior Reset generation in scope. Success is shown only after every backend generation is verified absent and daemon plus local finalization complete.
- Failed and indeterminate deletion remain visible and retryable. A transport timeout or disconnect never becomes local success.
- Durable outstanding work owned by the device disables Reset, Delete, and Delete all in the UI; the ledger independently fences races.
- Revocation returns the app to enrollment and prevents the credential from resuming or mutating sessions.

The catalog and lifecycle status expose no thread ID, transcript preview, raw provider frame, credential, task payload, or backend error detail. There is no cross-device history, offline queue, background lifecycle work, or automatic deletion retry.

## Deterministic and device verification

Run the focused contracts and Android build from the repository root:

```sh
bun test apps/android/src/control.test.ts apps/control/src/ledger.test.ts apps/control/src/service.test.ts
bun run android:build
```

The physical-device gate is explicit because it syncs the current WebView assets, installs the debug app and test package, and clears their data on the selected ADB device:

```sh
OVERSEER_ANDROID_LIFECYCLE_ACCEPTANCE=1 \
OVERSEER_ANDROID_DEVICE=<adb-serial> \
bun run spike:android-lifecycle
```

The gate uses an opt-in instrumentation seeder to place one disposable encrypted enrollment in Android Keystore, ADB reverse to a disposable in-memory daemon, and the real native/WebView client. It proves exact Resume; confirmed Reset to generation 2 with an empty backend thread; owning-device outstanding-work blocking; revocation blocking during both initial lifecycle work and retry; an injected indeterminate delete-one with visible Retry; backend-verified and locally finalized delete-one/delete-all; and revocation afterward. Its `finally` cleanup force-stops and clears the app, removes only its allocated ADB forward/reverse mappings, and closes the disposable service and ledger.

The 2026-07-30 physical run passed all semantic assertions with four observed confirmations and zero backend generations remaining. Retained output contains booleans and counts only; no credential, session content, provider payload, transcript, audio, or device identifier is retained.
