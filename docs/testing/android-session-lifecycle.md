# Android session lifecycle acceptance

The phone shows the owner's one conversation, in which every device has sessions of its own ([ADR 0005](../adr/0005-one-continuous-conversation.md)). Reset and deletion are under **History** in Settings and cover the sessions of this phone. It reads what other devices added, and never resumes, resets or deletes their sessions.

## User contract

- Opening the app shows the newest message and connects silently to the session that the daemon names. Nobody chooses, resumes or starts one. The microphone is requested only when starting voice. Ending voice returns to the conversation.
- What is typed without a connection waits on the phone, also through a restart, and is sent once the connection is back.
- After a Reset or a deletion the chat goes on by itself.
- Confirmed Reset rotates an idle session to a verified empty generation, advances its context boundary, and shows success only after the new binding is published.
- Confirmed Delete and Delete all freeze every current/prior Reset generation in scope. Success is shown only after every backend generation is verified absent and daemon plus local finalization complete.
- Failed and indeterminate deletion remain visible and retryable. A transport timeout or disconnect never becomes local success.
- Durable outstanding work owned by the device disables Reset, Delete, and Delete all in the UI; the ledger independently fences races.
- Revocation returns the app to enrollment and prevents the credential from resuming or mutating sessions. A phone that finds itself removed clears the chat, waiting messages and drafts at once.

The default catalog and lifecycle status carry content-free metadata. The authenticated Android library explicitly requests `view=library` to display the first accepted task title and latest task state in the active generation. Reset clears that label. There is no background lifecycle work or automatic deletion retry.

## Deterministic and device verification

Run the focused contracts and Android build from the repository root:

```sh
bun test apps/android/src/control.test.ts apps/control/src/ledger.test.ts apps/control/src/service.test.ts
bun run android:build
```

The physical-device gate requires Android 16 (API 36) or newer. It syncs the current WebView assets, installs the debug app and test package, and clears their data on the selected ADB device:

```sh
OVERSEER_ANDROID_LIFECYCLE_ACCEPTANCE=1 \
OVERSEER_ANDROID_DEVICE=<adb-serial> \
bun run spike:android-lifecycle
```

The gate uses an opt-in instrumentation seeder to place one disposable encrypted enrollment in Android Keystore, ADB reverse to a disposable in-memory daemon, and the real native/WebView client. It proves that the phone connects by itself to the named session; confirmed Reset to generation 2 with an empty backend thread; owning-device outstanding-work blocking; revocation blocking during both initial lifecycle work and retry; an injected indeterminate delete-one with visible Retry; backend-verified and locally finalized delete-one/delete-all; and revocation afterward. Its `finally` cleanup force-stops and clears the app, removes only its allocated ADB forward/reverse mappings, and closes the disposable service and ledger.

The 2026-07-30 physical run passed all semantic assertions with four observed confirmations and zero backend generations remaining. Retained output contains booleans and counts only; no credential, session content, provider payload, transcript, audio, or device identifier is retained.

## Active voice calls

Starting voice in the visible app opens provider media and an Android microphone foreground service. Locking the screen or switching apps keeps that call active. The microphone icon mutes the current provider's input track. Tap the speaker icon beside it to choose **Speaker** or an available headset. **Speaker** uses the loudspeaker away from your face and the earpiece when the proximity sensor detects your ear.

The enrolled app offers notification permission when opened. Allow it to receive walking directions and the ongoing call notification with **Hang Up**. If notifications are disabled, reopen Overseer to hang up. A transient audio-focus interruption holds input and output. When focus returns, Overseer reopens microphone capture on the same call and restores the user's mute choice. If another app takes the focus for good, such as a video, the call goes on and that app plays more quietly beside it. Ending from the notification and dismissing the task stop the call. A call from the assistant button goes on when the task is dismissed. Activity destruction releases its WebView media and the native provider connection.

To reproduce a phone-call interruption on the QA emulator, start the [voice self-test](android-openai-voice.md) with `--hold`. Start voice in the app, verify a spoken turn, and mute. Use the bound Device panel driver to simulate the interruption.

```sh
"$OVERSEER_ANDROID_DRIVER" telephony call 2025550147
"$OVERSEER_ANDROID_DRIVER" telephony accept 2025550147
"$OVERSEER_ANDROID_DRIVER" telephony cancel 2025550147
"$OVERSEER_ANDROID_DRIVER" open com.heliasar.overseer.dev --foreground
```

Confirm the microphone icon still shows a slash and the **Mute microphone** toggle is pressed. Unmute and run `bun run android:voice:audio --device "$ANDROID_SERIAL" --active-call --say "Repeat this phrase exactly. Yellow tulips."` Listen to the recording and verify the words. End voice and press Enter in the self-test terminal to clean up.

To verify on a physical phone, start a call with earbuds connected. Open the output picker, select the earbuds, lock the screen and complete another spoken turn. Move the phone to and from your ear and confirm the call stays on the earbuds. Unlock the phone, select **Speaker** with the earbuds still connected, then repeat and confirm the call switches between earpiece and loudspeaker. Select the earbuds again, disconnect them, and verify the picker removes them and the call continues on **Speaker**. Mute, interrupt the call with another audio app, and return. Verify that mute still holds, then unmute and speak. End the call from the notification with the phone locked. Confirm the notification and microphone indicator clear and that the same thread opens silently afterward. Emulator microphone/speaker tests cover the virtual audio path; radio, headset hardware and OEM power policy require the phone run.

## Calls from the assistant button

[Calls from the assistant button](../architecture/android-assistant-calls.md) says what the owner must see. The call lab runs the real daemon with a pretend voice that answers with a tone. It reaches no provider and costs nothing. It clears the debug app on the emulator, enrolls it and makes it the assistant.

```sh
bun run --cwd apps/android sync
apps/android/android/gradlew -p apps/android/android :app:installDebug :app:installDebugAndroidTest
ANDROID_SERIAL=emulator-5554 bun test ./scripts/android-assistant-call-lab.ts
```

It serves until it is stopped. Press the assistant key with `adb shell input keyevent KEYCODE_ASSIST`, or hold the power button. `curl localhost:8931/state` gives the state of each call, the microphone frames that arrived and the epoch of each session. `/say` adds a turn to the transcript and `/hangup` ends the call as she would. `/ask` starts a request in the call, and `/act` uses one of her tools in the latest request, such as `open_link`. The head of the script lists them all.

The lab has a camera too. Start the emulator with `-camera-back imagefile:<jpg>` and `-camera-front imagefile:<jpg>` to have people in front of it. It loads each picture once, and upright it shows about the left half of one that is 2100 by 2800. `adb emu sensor set acceleration 1.02:9.75:0` leans the phone by 6 degrees. After `/ask`, take a photo with `/act` and `{"tool":"take_photo","args":{"people":2}}`. `/told` lists what the voice heard meanwhile.

Go through these after a change to how photos are taken. No picture may appear in the gallery where it says so:

1. Take one with each camera, upright and lying, from the call view, from another app, and in a call from the assistant button with Overseer closed. Look at the countdown, and that the live view goes on afterwards.
2. During a long countdown go Home, lock the phone, break off the request, open the camera app, and take the camera away with `adb shell cmd media.camera set-uid-state com.heliasar.overseer.dev idle` (`reset-uid-state` gives it back). Each answers within seconds why there is no picture. The next request works.
3. Ask for more people than there are, with `"waitSeconds":5`. Once she is told that it did not work, the view is small again, the screen may go dark, and `/told` gets no more about how people stand. The next request starts it again.
4. Take the camera away in a running call with `adb shell pm revoke com.heliasar.overseer.dev android.permission.CAMERA`, which ends the app, call again and ask for a photo. Allow it in the dialog. The photo is taken without asking again. `PhotoPermissionTest` covers the rest of that dialog: a photo taken back, the end of the call and the way to another app. It runs only while the camera is not allowed, so revoke it before each of its tests. The lab itself allows the camera when it starts.
5. Finish one with `finish_photo`, pull it and its original, and compare `exiv2 -pa` of both. They differ in orientation, size and the small preview only.
6. Ask for one with `"zoom":1` and one with `"zoom":3`. Everything is three times as large in the second. Ask for a third without a zoom: it stays at 3, also if the live view was zoomed before any photo. `LiveCameraZoomTest` covers that on an emulator with `-camera-back emulated`, as its other cameras cannot zoom. On a phone with several lenses compare `exiv2 -g FocalLength` of the originals. A longer one shows that Android changed the lens. It decides that itself and may enlarge the picture of the wide lens instead, in poor light or up close.

Go through these after a change to the window, the notification or who runs the call:

1. Start over the camera and over another full-screen app. Go Back, Home, to recent apps and into another app, and turn the phone. The window stays or comes back.
2. **Hide**, drag the small window, open it again, and press the button a second time. There is still one call.
3. Open Overseer while the call connects and while it runs. The call view shows the same call with its whole time, and the window is gone. Leave, return, and swipe the app away. The microphone frames go on throughout, unless the call is muted.
4. Lock and unlock the phone. The window comes back after the PIN and is never over the lock screen.
5. End one call each from the window, the small window, the app, the notification and `/hangup`. The window, the notification, the call view and the service all go.
6. Open a link with `/act` in a call from the button, in a call from the app and in typed chat, each time with another app in front. It opens at once and the small window stays. With a screen lock on and the phone locked, a notification waits instead. For typed chat the script says how to stand in for the push that wakes the app.
7. Open something that plays sound. The microphone frames and their level go on, the sound is quieter until the call ends, and `adb emu gsm call 5551234` still interrupts both.
