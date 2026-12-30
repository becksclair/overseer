# Control a paired Android device

Use Python 3 and Android SDK platform-tools on the host. Authorize the computer on the device first. The harness uses Android’s built-in tools and needs no helper app.

## Name a target once

Run `adb devices -l` and copy an entry marked `device`. For USB or an already connected wireless transport, use its full first column, including any spaces.

```sh
python3 scripts/android_device.py tablet bind "$ADB_ADDRESS"
```

For a paired phone reachable through Tailscale, use the **connection** port on the Wireless debugging page. Bind the connected address and pin the route to that host.

```sh
adb connect "$TAILNET_IP:$PORT"
python3 scripts/android_device.py redmi bind "$TAILNET_IP:$PORT" --via "$TAILNET_IP"
```

Each name gets a private file under `$XDG_CONFIG_HOME/overseer/adb-targets/` (default `~/.config/overseer/adb-targets/`). A name cannot be overwritten by binding again. Commands verify the hardware serial and use that connection’s transport ID. A changed serial stops the command. If the port rotates, the harness can reuse an attached connection or a matching ADB mDNS advertisement. With `--via` it keeps the chosen host. When mDNS is unavailable, run `adb connect` again with the new port.

## Inspect and interact

```sh
app=com.heliasar.overseer
python3 scripts/android_device.py redmi status --package "$app"
python3 scripts/android_device.py redmi open "$app"
python3 scripts/android_device.py redmi ui
python3 scripts/android_device.py redmi wait "$app" --text Online
python3 scripts/android_device.py redmi click "$app" --description "Open conversation"
python3 scripts/android_device.py redmi key BACK
python3 scripts/android_device.py redmi screenshot /tmp/phone-check.png
```

Replace the package and selectors to drive another app. Combine exact `--id`, `--text` and `--description` when needed. A click requires a unique enabled, clickable control with visible bounds. Use `tap PACKAGE X Y` or `swipe PACKAGE X1 Y1 X2 Y2` with coordinates from a current screenshot when a control lacks a selector. Gestures check the focused package immediately before input. Navigation keys are device-wide.

Android allows only one UI automation session at a time. If another tool holds it, screenshots and package status still work. Keep screen data private. Screenshots require a new file, and UI dumps can include personal content even though password fields are filtered.

## See which keys arrive on a call

A phone whose calls Overseer answers can log the key tones it hears, to check key presses from another phone. The log is off by default because keys can be PINs. It holds no audio. Switch it on before the call:

```sh
adb -s "$ADB_ADDRESS" shell setprop log.tag.OverseerHeardKeys DEBUG
adb -s "$ADB_ADDRESS" logcat -v time -s OverseerHeardKeys
```

`Listening for keys` appears once the assistant hears the call, then a line for each key. Switch it off with `setprop log.tag.OverseerHeardKeys INFO`. A restart of the phone also does that.

Keys that were sent as `audio_tone` are part of the call audio. Keys that were sent as `network_key` travel apart from it, and the receiving phone's modem decides whether to play them. If they appear, they arrived. If they do not, that alone does not show that they were lost.

## Verify an Overseer release

This updates a real phone. For the standard check on an emulator, see [Verify the installed release](vesper-updates.md#verify-the-installed-release).

On Android 16 (API 36) or newer, with the phone unlocked and idle, supply the version from the [stable Android feed](vesper-updates.md). For example, to verify 14.5.0 on the named Redmi, run

```sh
python3 scripts/android_update.py redmi 14.5.0
```

This uses the installed app’s signed Vesper update path. It opens Overseer if needed. If already in front, the app keeps its normal check schedule. Use `--timeout 960` to cover the 15-minute interval. Export `OVERSEER_UPDATES_ORIGIN` with the same HTTPS base as the installed release. The script checks that the feed offers the expected version before opening Overseer and checks the installed version afterward. The version is an expectation. The app always follows stable, so avoid switching releases during a test.

On Xiaomi it looks for the **Update Overseer?** dialog with its Vesper message, then the Android installer’s **Overseer** and **Update** labels. If the dialog was put off for later, it opens it again from **Update ready · Install**. Before tapping again it checks Android’s system activity log for a single installer request from Overseer’s APK provider since the first tap.

Other manufacturers use the app’s automatic update path.

The command verifies the installed package version and relaunches the app after an upgrade. It exits immediately if already current. Check enrollment, microphone access and connectivity separately. If a permission, localized dialog or unfamiliar screen blocks the flow, inspect it before proceeding. The script does not unlock the phone, change permissions or sideload an APK.
