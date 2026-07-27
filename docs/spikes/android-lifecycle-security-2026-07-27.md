# Android lifecycle and security spikes — 2026-07-27

## Device

- Samsung SM-S948B, Android 16, connected over USB and unlocked.
- Debug application built and installed with Java 21.
- All UI taps were derived from `uiautomator` bounds rather than screenshots.

## Passed

- A WebView microphone track stayed live for a 10-second capture in the foreground and reported mono 48 kHz, three input devices, and one output device.
- The same timed capture completed after the app was backgrounded and returned to the foreground without a crash or WebView recreation.
- The timed capture completed across a lock/wake/dismiss-keyguard cycle without a crash. This is lifecycle survival evidence, not a claim of supported background voice.
- Force-stop/relaunch recreated the WebView and incremented its persisted boot marker.
- Wi-Fi was disabled during the test; validated LTE took over and the phone reached the development machine's tailnet address. Wi-Fi was restored afterward.
- Android reported the built-in speaker as the active communication device, and the WebAudio output context ran a bounded tone probe. No wired route was attached.
- A native Capacitor plugin generated a 256-bit AES/GCM key in Android Keystore, encrypted a probe enrollment token, recovered and decrypted it after app reinstall/relaunch, and revoked both ciphertext and key. No token or key value crossed the reported test output.
- Credential status is lookup-only and never creates a replacement key when the alias is missing. Revocation deletes the key only after encrypted SharedPreferences removal succeeds; a failed ciphertext removal reports `revoked: false` and preserves the key so the stored value is not orphaned irrecoverably.
- The Android crash buffer remained empty during the exercised flows.

## Failed or blocked

- The analyser observed zero amplitude in both 10-second captures. Track acquisition and timing passed, but actual non-zero microphone samples are **not proven**. A controlled acoustic source or a person speaking during capture is required.
- Bluetooth routing was not exercised. Classic Bluetooth was disabled and no active Bluetooth audio route existed, although the device has bonded devices.
- Wired-headset routing was not exercised because no headset was attached.
- Incoming-call, alarm, and audio-focus-loss behavior require an actual second phone/alarm event while a live provider session is active.
- Speaker routing was observed through `dumpsys audio`; audible provider playback has not yet been proven.

These unresolved items remain acceptance gates and must not be inferred from the successful lifecycle smoke tests.
