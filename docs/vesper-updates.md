# Publishing Overseer updates

A full release builds Mac and Android on macOS and optionally builds Linux on a remote builder. [Publishing from Linux](#publish-from-linux-without-a-mac) updates Android and Linux while keeping the last Mac build. The update host serves the Mac ZIP, Android APK, Linux tarball, and update feeds under its tailnet HTTPS path `/overseer/updates/`. The publisher's SSH account needs write access to the release root. The static server needs read access to that directory and its `stable` symlink. The host needs rsync and Python 3.11 or newer.

## Configure the publisher

The update channel's addresses stay out of the repository. Put them in `~/.overseer/release.env` on each publisher. The maintainer's private notes hold the real values.

```sh
OVERSEER_UPDATES_ORIGIN=https://<update-host>/overseer/updates
OVERSEER_UPDATES_SSH_HOST=<ssh-alias>
OVERSEER_UPDATES_REMOTE_ROOT=/srv/<path>/overseer-updates
OVERSEER_ANDROID_GOOGLE_SERVICES_JSON=~/.config/overseer/releases/google-services.json
```

- `OVERSEER_UPDATES_ORIGIN` is the HTTPS base that installed clients poll. Release builds embed it, and the publisher downloads from it to verify each release.
- `OVERSEER_PUBLIC_UPDATES_ORIGIN` (optional) is a second HTTPS base that serves the same files at the same paths, for Android phones that cannot reach the first one. The app embeds it, tries it first and falls back to `OVERSEER_UPDATES_ORIGIN`. Copy the files unchanged: the feed keeps naming the first base. The host must answer `Range` requests with 206 and must not redirect.
- `OVERSEER_UPDATES_SSH_HOST` is the SSH host or `~/.ssh/config` alias for the update host.
- `OVERSEER_UPDATES_REMOTE_ROOT` is the absolute release directory on the update host.
- `OVERSEER_ANDROID_GOOGLE_SERVICES_JSON` is the Firebase client file for `com.heliasar.overseer`, kept outside the repository. Use the project that the daemon's `OVERSEER_FCM_PROJECT_ID` names. An app built without it can never register for notifications or phone line wakes, so the publisher stops if the file or the built APK lacks it. If the file is lost, download it again from the Firebase console under **Project settings → Your apps**.
- `OVERSEER_ARCORE_API_KEY` (optional) is an Android-restricted ARCore Geospatial API key embedded into the Android APK (`com.google.android.ar.API_KEY`) to enable outdoor sub-meter VPS bursts; omitting it leaves Android on fused GPS+IMU fallback.
- `OVERSEER_ARCORE_IOS_API_KEY` (optional) is an iOS bundle-ID-restricted ARCore Geospatial API key embedded into the iPad app (`OverseerARCoreAPIKey` via `scripts/ipad.sh`) to enable outdoor sub-meter VPS bursts; omitting it leaves iPadOS on CoreLocation+CoreMotion fallback.
- `OVERSEER_LINUX_BUILD_SSH_HOST` (optional) is the SSH alias of the Linux x64 builder host. When set, `bun run release:publish vX.Y.Z` builds `Overseer-X.Y.Z-linux-x64.tar.gz` in a clean detached git worktree at the tagged commit on that host in parallel with the local Mac and Android builds, pulls the verified archive back, signs it with the Ed25519 release key, and publishes `Overseer-X.Y.Z-linux-x64.tar.gz.sig` and `linux-x64.json` alongside macOS and Android in the same atomic release. The builder host needs `mise`, which supplies the Bun version pinned by the tagged commit. It builds in `/var/tmp`, or `TMPDIR` when the host's login shell sets one, and needs several free gigabytes there.
- `OVERSEER_LINUX_BUILD_REPO` (optional, default `~/projects/overseer`) is the repository path on the Linux builder host.
- `OVERSEER_LINUX_ARCH` (optional, default `x64`) is the Linux architecture (`x64` or `arm64`) expected on the Linux builder host.
- `OVERSEER_LINUX_SIGNING_KEY` (optional, default `~/.config/overseer/releases/linux-signing.pem`) is the Ed25519 PEM private key used whenever Linux is published.
- `OVERSEER_LINUX_SIGNING_PUBLIC_KEY` (optional in `release.env`; required when running standalone `bun run release:linux --publishable`) is the base64-encoded SPKI DER Ed25519 public key pinned into packaged Linux builds. During `bun run release:publish`, the publisher derives it automatically from `OVERSEER_LINUX_SIGNING_KEY` and passes it to the Linux builder.

A non-empty environment variable with the same name overrides the file. The publisher fails before it does any work if a value is missing. A publishable Mac build (`bun run release:mac --publishable`) and an Android release build fail without `OVERSEER_UPDATES_ORIGIN`, and a publishable Linux build (`bun run release:linux --publishable`) fails without both `OVERSEER_UPDATES_ORIGIN` and a valid `OVERSEER_LINUX_SIGNING_PUBLIC_KEY`, so a release never ships without its update channel and pinned verifier key. Builds that are not releases leave the updater off.

### Provision Linux Ed25519 release signing

Generate the persistent Ed25519 private key once on the release Mac and keep it owner-only:

```sh
mkdir -p ~/.config/overseer/releases
chmod 700 ~/.config/overseer/releases
openssl genpkey -algorithm ED25519 -out ~/.config/overseer/releases/linux-signing.pem
chmod 600 ~/.config/overseer/releases/linux-signing.pem
```

To derive the base64 SPKI DER public key for standalone `bun run release:linux --publishable` builds (for example when bootstrapping a Linux machine directly):

```sh
openssl pkey -in ~/.config/overseer/releases/linux-signing.pem -pubout -outform DER | base64 | tr -d '\n'
```

How `linuxSigner` pinning works:

- When building Linux, `bun run release:publish` derives the Ed25519 public key (base64 SPKI DER) and its lowercase SHA-256 fingerprint (`linuxSigner`), passes `OVERSEER_LINUX_SIGNING_PUBLIC_KEY` to the Linux builder so the binary pins that key at compile time, and signs a canonical newline-delimited payload (`overseer-linux-release-v1`, `version`, `arch`, `filename`, `size`, `sha256`).
- The publisher writes the detached `Overseer-X.Y.Z-linux-<arch>.tar.gz.sig`, embeds `signature` and `signer` in `linux-<arch>.json`, records `linuxSigner` in `release.json`, and verifies both the detached `.sig` file and feed signature over HTTPS before activating `stable`.
- `scripts/release-channel.py` allows an existing unsigned Linux channel (such as `v10.22.0`/`v10.23.0`) to upgrade to a signed release once, and thereafter refuses any release that changes or drops `linuxSigner`.
- Packaged Linux builds fail closed if `OVERSEER_LINUX_SIGNING_PUBLIC_KEY` is missing or invalid, verify the feed signature before downloading, and re-verify the signature against the actual downloaded bytes' `size` and `sha256` before extracting.

## Recover release signing

The owner’s private 1Password vault holds one recovery copy per platform. Search for `Overseer Release Recovery` and select the Android, Mac or Linux document. Each ZIP contains sensitive material, including any required passwords. Download and extract it only into a new owner-only directory on the replacement publisher. Preserve any existing files before restoring. Use mode 0700 for directories and 0600 for files.

- **Android** — Restore the PKCS12 keystore and `android-signing.properties` together under `~/.config/overseer/releases/`. Check that `storeFile` resolves to the restored keystore. Keep the saved alias and both passwords.
- **Mac** — Restore `signing.keychain-db`, `unlock` and `overseer-release.cer` together under `~/Library/Application Support/Overseer Release Signing/`. The publisher unlocks this keychain directly. Verify that the `Overseer Personal Release` identity includes its private key and that the certificate matches the last trusted release before signing.
- **Linux** — Restore `linux-signing.pem` under `~/.config/overseer/releases/`. Compare its derived public key with the key pinned by the existing build.

Before publishing, compare each signing identity in use against the last trusted release. Stop on a mismatch. Remove the downloaded ZIP and temporary files after verification. Reprovision Apple development certificates separately. Refresh and verify the recovery documents after a signing change.

## Choose the version

Read the `tag` in the stable release record at `https://<update-host>/overseer/updates/stable/release.json`. Review changes since that tag, for example with `git log v0.1.26..HEAD` if the record says `v0.1.26`. All new builds use one version. Choose the highest applicable bump across those changes and reset each component to its right to zero.

| Bump  | When to use it                                                                                                            | Example starting from `0.1.26` |
| ----- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Major | A substantial new capability, such as adding video calls to the voice client.                                             | `1.0.0`                        |
| Minor | A smaller new feature, such as letting users rename a saved session.                                                      | `0.2.0`                        |
| Patch | Bug fixes, dependency updates, maintenance, and small tweaks to existing behavior, such as correcting a microphone label. | `0.1.27`                       |

Before every new tag, including a correction, check local and remote release tags, registered releases and any in-flight reservation with the publisher. Use the bump from stable as the minimum. Choose an unused version at least that high and strictly above all published, tagged and reserved versions. Never move a tag.

## Publish a version

1. Set `version` in the root `package.json` to the chosen `X.Y.Z`. Commit that change and tag the exact commit `vX.Y.Z`. Push the commit and tag to `origin` when `OVERSEER_LINUX_BUILD_SSH_HOST` is configured so the Linux builder can fetch the exact tagged commit. The publisher checks that the tag, HEAD and package version agree and that the checkout is clean.
2. On the configured Mac the publisher selects the dedicated `Overseer Personal Release` identity in `~/Library/Application Support/Overseer Release Signing/signing.keychain-db`, the owner-only `~/.config/overseer/releases/android-signing.properties`, and (when `OVERSEER_LINUX_BUILD_SSH_HOST` is set) the owner-only Ed25519 key `~/.config/overseer/releases/linux-signing.pem`. Set `OVERSEER_MAC_SIGNING_IDENTITY`, `OVERSEER_ANDROID_SIGNING_PROPERTIES`, or `OVERSEER_LINUX_SIGNING_KEY` to override those defaults. See [Recover release signing](#recover-release-signing) for the private recovery copy. Set `ANDROID_HOME` to the Android SDK and make the repository’s pinned mise tools available.
3. Immediately before every publish or retry, reread stable under exclusive publisher ownership. If the intended release is already stable, verify it and stop. Otherwise set `stable_tag` from the refreshed record and `candidate_tag` to the intended tag. Require a newer version and confirm the candidate includes the current stable source with `git merge-base --is-ancestor "$stable_tag" "$candidate_tag"`. If ancestry is missing or uncertain, stop. Rebuild any outstanding correction on top of current stable, choose a fresh version and verify affected behavior. Never just bump an obsolete checkout.

   From the repository root on the release Mac, run `bun install --frozen-lockfile`, because the tag may need a package that the checkout does not have yet. Then run the publisher with that tag. The configured shell supplies the pinned Bun, and the publisher invokes mise for the Android tools.

```sh
bun run release:publish vX.Y.Z
```

The command builds macOS and Android locally (and Linux x64 on `OVERSEER_LINUX_BUILD_SSH_HOST` when configured). Before any upload it extracts each desktop archive and starts its bundled `overseerd` twice, each time with a fresh temporary home. Both runs must start and resume a session with T3 offline and exit cleanly. The second selects the Brain and uses loopback Codex and Hindsight fixtures. The helper must return one labeled memory result to the model and cancel the task before any reply needs judging. It also checks the package and version of the signed APK and of the watch app inside it, that both have the same signer and that the watch app runs on 32-bit and 64-bit watches. It uploads into a temporary directory, checks all file digests, registers the immutable release and verifies what clients will receive through the tailnet HTTPS endpoint. The release host downloads and hashes the large archives from its own HTTPS address, because sending them back to the Mac takes minutes. The Mac checks the feeds, the signatures and each archive’s availability and size. Once those checks pass, it switches `stable` atomically. A failed transfer leaves the previous stable release available. Resume the same tag and source only after repeating step 3. A registered release with matching source is reused. For changed source, start again at **Choose the version**.

### Publish from Linux without a Mac

Use a Linux builder matching the stable Linux architecture. Configure `~/.overseer/release.env` as above, including the Firebase file for `com.heliasar.overseer`. Verify SSH write access to the update host and HTTPS access to the channel. Restore the existing `android-signing.properties`, its PKCS12 keystore (check `storeFile`) and `linux-signing.pem` under `~/.config/overseer/releases/` with owner-only permissions.

Install the pinned Bun, mise, `flock`, rsync, Java 21 and the Android SDK. Set `ANDROID_HOME` to the SDK. The publisher uses `/usr/lib/jvm/java-21-openjdk` when available. For another installed JDK, export `MISE_JAVA_VERSION=path:/path/to/jdk-21`.

Follow the same version, clean checkout and retry checks. Push the commit and tag so the iPad updater can fetch them. Run these commands from the tagged checkout.

```sh
bun install --frozen-lockfile
bun run release:publish vX.Y.Z --without-mac
```

Linux builds locally in a clean worktree, ignoring the remote builder setting. The channel requires an existing stable Mac build. It preserves the Mac feed and signing identity and records the original tag in `macTag`. Keep that release directory available. No iPad build is requested. The iPad updater on the Mac picks up stable once the Mac is online. For the next Mac build, publish a newer tag normally with the same signers. Never backfill an existing tag.

Never put a new Android app in front of an older daemon. A daemon rejects readings with a field that it does not know, such as `canWrite` of a calendar, and then gets no calendar from that phone. Update the daemon first.

## Verify the installed release

Run after `stable` is live and any new Mac build has installed. For a release published with `--without-mac`, omit `--mac`. The Mac check reports the retained tag and skips, so expect exit status 2 when Android passes.

```sh
ANDROID_TMP=/var/tmp ~/Android/Sdk/emulator/emulator @Pixel_9a_Overseer_390 -read-only -no-snapshot -no-window -gpu swangle &
bun run release:verify vX.Y.Z --serial emulator-5554 --mac <ssh-alias>
adb -s emulator-5554 emu kill
```

The tag must be the current stable release. Use an Android 16 (API 36) or newer emulator and start it exactly like this. With `-port`, the checks cannot identify it and are skipped. Without `-gpu swangle`, emulator 37.2.5 draws with an old SwiftShader library that crashes while the app reopens after the calendar prompt. `-gpu host` avoids that crash too, but fails without a desktop session. If another emulator is already running, the new one takes the next serial, such as `emulator-5556`: check `adb devices` and use that one in both commands. Run the second command from any checkout on the host that has the emulator, with `OVERSEER_UPDATES_ORIGIN` configured there as above. Leave out `--mac` when that host is the Mac itself. Each check reports `PASSED`, `FAILED` or `SKIPPED` with the reason.

- **Mac microphone grant** — The installed app has the released version, signing identity and main executable, its signature is valid, and macOS still grants it the microphone. This only reads. It never prompts, records, or restarts the app.
- **Android release install** — The emulator has room for the APK, which is checked first. Android then holds the published bytes, and the app reaches its first screen.
- **Android calendar consent** — Sharing starts off, Android asks only after opting in, denial keeps it off, a retry grants `READ_CALENDAR` and `WRITE_CALENDAR` and nothing else, the choice survives a relaunch, and opting out leaves Android's permission alone. The signed app cannot be enrolled without a server, so this uses a debug build of the released commit with a made-up offline enrollment.

The exit status is 0 only when all three passed. It is 1 if any failed and 2 if none failed but any was skipped. An emulator that crashes during a check counts as skipped, because that says nothing about the app. A skipped check is unverified: say so in the release report, or fix the reason and run the command again.

The command accepts only an `emulator-NNNN` serial, so it can never reach a phone. The emulator must run with `-read-only`, which discards everything the checks install and leaves the AVD as it was. Its changes go to `ANDROID_TMP`, so keep several gigabytes free there. Without that variable they go to `/tmp`, which is often held in memory. An emulator that crashes leaves its `emulator-*` files behind: delete the ones you created. If `mise` cannot install the pinned Java on the host, set `MISE_JAVA_VERSION` to an installed Java 21.

## Go back to a version from before the operator lanes

Schema 90 gives the typed chat its own operator thread, and no older version can open such a ledger. Before that step the daemon writes a copy next to the ledger, named `<ledger>.v89-before-operator-lanes` after the schema it had. If the copy fails, for example because the disk is full, the ledger stays as it was and the daemon stops with the reason. An older version still opens it. The next start tries again.

To go back, quit Overseer, move the ledger aside together with the `-wal` and `-shm` files beside it, copy that file to its name and install the older version. What was recorded since the upgrade is only in the ledger that you moved aside. The copy also keeps conversations that are deleted after the upgrade, so remove it once you no longer need it.

## Copy, move or put back a ledger

The daemon keeps a write-ahead log beside the ledger, in a file with the ledger's name and `-wal`. While the daemon runs, and after it was killed, the last changes are only in that file.

- **Copy** a ledger with SQLite, which includes the log: `sqlite3 -readonly <ledger> "VACUUM INTO '<copy>'"`. This also works while the daemon runs. The [nightly backup](../deploy/vesper/backup/README.md) does the same.
- **Move** a ledger only after the daemon has ended, with the `-wal` and `-shm` files that are beside it.
- **Put back** a copy only after the daemon has ended. Move the old ledger aside first, with its `-wal` and `-shm`. A log that stays behind would be applied to the copy and damage it.

An older version of the same schema needs no preparation. It turns the ledger back to a rollback journal when it starts and removes both files, also after a daemon was killed. No other program may have the ledger open at that moment.

## Watch app

Each release APK for the phone carries the watch app of the same version as `assets/watch.apk`. Gradle builds, shrinks and signs it with the phone app from the same tag and signing properties, on a Mac as well as on Linux. A failed watch build fails the release. The watch app needs no feed or download of its own, and works on a phone that is offline.

To bring it to the watch, open **Settings › Watch** in Overseer on the phone and tap **Install watch app** or **Update watch app**.

- **First installation.** Android only lets a computer or another ADB client install an app on a watch from outside a store, so the phone acts as one. The page leads through the settings on the watch and asks for its pairing code once. Phone and watch need to be on the same Wi-Fi. If there is none, or it keeps devices apart, the page asks for the phone's hotspot. Android does not let an app switch that on.
- **Later updates.** The phone sends the new version over the Wear Data Layer, usually Bluetooth, and the watch app installs it. Nothing has to be done on the watch. If the watch refuses, the phone falls back to wireless debugging with the pairing it already has.

An older watch app without this feature needs the first installation once. A debug build of the watch app has its own application ID and stays beside the release until it is removed on the watch.

To try the page with a debug build, build the phone app with `-PwithWatchApp=true`.

## First installation and verification

The phone APK requires Android 16 (API 36) or newer. Phones below Android 16 receive no further updates.

Install `dist/releases/vX.Y.Z/mac/Overseer.app` and the signed APK in `dist/releases/vX.Y.Z/channel/` once to bootstrap the release clients. On Linux, run `bun run release:linux --publishable --install` (or download `Overseer-X.Y.Z-linux-x64.tar.gz` from `stable/linux-x64.json`, extract `Overseer/` into `~/.local/opt/overseer`, symlink `~/.local/bin/overseer`, and install `com.heliasar.overseer.desktop`). If the artifacts are absent locally, download the Mac ZIP from `releases[0].updateTo.url` in `stable/mac-arm64.json`, the Linux tarball from `url` in `stable/linux-x64.json`, and the APK from `url` in `stable/android.json`. Extract the desktop archive before installing it.

On later publishes, let the installed clients discover the new version over Tailscale. End any active call before accepting installation. Verify installed versions, existing enrollment, and microphone access after relaunch. Installing the second version by hand skips the updater and cannot verify the release channel.

On Xiaomi phones, Overseer downloads and verifies the signed APK, then offers **Update**. Confirm in Android’s package installer. On other supported phones, Android can apply a self-update without an extra confirmation. For an authorized test phone, the [Android device harness](android-device.md) can handle both prompts and verify the installed version.

Mobile reminder, usage and post-call usage refreshes do not delay automatic updates. These reads are passive even when triggered manually. Control connections, calls, other device requests and their disconnect or activity grace periods still protect active work.

A Mac or Linux app that hosts the daemon also waits while a restart would end work, whichever device that belongs to: a live call, a request, helper or routine that is running, a card that waits for approval, or a side question. A message card that [stays open by itself](architecture/operator-control-runtime.md#cards-that-stay-open) does not delay it. Work that has shown no sign of life for an hour no longer delays the update. For a call, also one on the phone line, that is an hour since it began, since anyone last spoke in it and since anything was last recorded in its conversation, so a call whose end the daemon missed does not delay updates forever. Queued requests and T3 coding jobs do not delay it, because they go on after the restart.

The stable feeds are `stable/mac-arm64.json` on Apple silicon, `stable/linux-x64.json` on Linux x64, and `stable/android.json` on Android. Each download URL contains its immutable version under `releases/vX.Y.Z/`. The update host remains a read-only HTTPS origin for clients.

Android releases include an `.apk.blocks` index alongside the signed APK. The feed carries its SHA-256 in `blocksV1`. When a new version is available, Android copies matching blocks from the installed APK and fetches missing ranges in order. Interrupted transfers keep their prefix. Older feeds or unavailable indexes use the ordinary APK transfer. The whole-file digest, package identity and signer must still match before installation. No previous release is needed on Vesper.

Once a release is live, the publisher deletes the older ones from the update host. It keeps the two before `stable` and the release that has the current Mac build. To get an older version again, build it from its tag.

## iPad Wi-Fi auto-updater

Personal Team iPad builds expire after 7 days and cannot use `itms-services://` OTA manifests. Instead, the release Mac runs a background LaunchAgent (`com.heliasar.overseer.ipad-updater`) every 15 minutes that keeps the paired iPad updated to `stable/release.json` and renews the 7-day signature whenever two days or fewer remain.

The updater keeps its checkout (`workspace`) and Xcode output (`derived`) in `~/Library/Application Support/Overseer iPad Updater/`, so each release rebuilds only what changed. A failed build deletes both and the next run starts clean. Deleting them by hand is also safe while the updater is idle.

Install or refresh the LaunchAgent on the release Mac from the main checkout:

```sh
bun run ios:updater:install
```

The installer discovers the paired iPad UDID and local Apple Development team, writes `~/Library/Application Support/Overseer iPad Updater/config.json`, migrates any existing receipt from the legacy `com.heliasar.overseer.skadi-renew` agent, removes the legacy plist, and loads `com.heliasar.overseer.ipad-updater` (logging to `~/Library/Logs/Overseer/ipad-updater.log`).

- `bun run release:publish vX.Y.Z` writes `prepare.json` to the same folder and starts the updater, which builds the iPad app while the release is still being published. It waits for that exact release to become stable before installing. If publishing fails, it does not install that release. A request that arrives while the updater is busy is handled before it exits.
- When `bun run release:publish vX.Y.Z` activates a new stable release on the release Mac and the updater is configured, it kickstarts the macOS GUI LaunchAgent (`launchctl kickstart gui/<uid>/com.heliasar.overseer.ipad-updater`, without `-k` so an in-flight install is never interrupted) so `xcodebuild` / `codesign` runs in the Aqua session with login-keychain access even for SSH-triggered publishes, falling back to `bun run ios:updater -- --target-tag vX.Y.Z` when the LaunchAgent is not loaded or `OVERSEER_UPDATES_ORIGIN` targets a non-default origin. If the iPad is away from home Wi-Fi or actively in use, publishing still succeeds and the LaunchAgent catches the iPad up automatically.
- Before installing, the updater checks `devicectl` running processes and local `overseerd` (`GET /v1/android/devices/activity`). Background-suspended apps with no active control session or recent HTTP activity update automatically; active calls or foreground sessions defer cleanly without interruption.
- Useful diagnostics: `bun run ios:updater -- --check` (read-only status) and `bun run ios:updater -- --prepare` (build and verify `candidate.app` without installing).

### When the iPad app cannot be renewed

The updater tells you through the Phone inbox of the daemon on the release Mac, which alerts the companion phone, the iPad and the Mac. The notification and the inbox item name the reason, what to do and when the app expires.

- An Apple account that Xcode no longer has is reported as soon as a build finds it, and once more when less than a day is left.
- A build that fails for another reason is reported once it has kept failing for six hours with two days or less left, and once more when less than a day is left.
- The rest is reported only once less than a day is left: an iPad on which Overseer is running, a build that cannot be installed, and an iPad that the updater cannot reach.

Where the cause is not known, the item says so. It always quotes what was reported.

Each problem is reported once for a signature, and a different one is reported again. A signing problem is taken back when a new build is signed. Every problem is taken back when the build is installed, or when the updater knows the latest release and the app needs no new build. A take-back that does not reach the daemon is tried again at the next runs. Until the daemon takes a report, the Mac also shows a banner, at most every six hours for one problem.

The updater runs from the checkout on the release Mac and the daemon comes with the Overseer release. Either can be updated first: an older daemon refuses the report, so the banner stays.

## Switch an existing Mac to the bundled daemon

Use this once when moving from a checkout-backed LaunchAgent to a release containing
`Overseer.app/Contents/Helpers/overseerd`. A headless host can keep its existing service manager.

1. Before stopping the service, confirm the new helper's version with
   `/Applications/Overseer.app/Contents/Helpers/overseerd --version`. Keep the old app and
   checkout available through verification.
2. Prepare `~/.overseer/daemon.env` under the account that runs Overseer. Use an owner-only
   directory (`0700`) and file (`0600`). Copy the daemon settings from the old working
   directory's `.env` and its LaunchAgent's `EnvironmentVariables`. Preserve the provider keys,
   public origin, any FCM project and credential-file path, custom port, database and T3
   overrides. Use absolute paths, including any custom `PATH`. A configured `PATH` replaces
   Finder's search path. Other entries supply defaults for unset environment variables.
3. Keep the existing ledger and credentials in place for the cutover. The app uses
   `~/Library/Application Support/Overseer/overseer.sqlite` for new databases. If that file
   is absent, it continues to use an existing `~/projects/overseer/.overseer/overseer.sqlite`.
   If both files exist or the previous service used a custom path, set `OVERSEER_DATABASE` to
   the previous ledger's absolute path. Existing device enrollments live in that ledger.
   The local control token and T3 credential normally live under `~/.overseer/`.
4. Once calls and operator work are idle, quit Overseer and disable the old job across logins.
   For the original user LaunchAgent, run:

   ```sh
   launchctl disable "gui/$(id -u)/com.heliasar.overseerd"
   launchctl bootout "gui/$(id -u)/com.heliasar.overseerd"
   ```

5. Open Overseer. Check that the desktop is online and your enrolled phone is still listed
   in Settings. Quit the app and confirm the loopback listener disappears. Reopen it and
   confirm the phone reconnects. Subsequent Mac updates include the daemon automatically.

To return to the previous installation, quit the bundled app, restore the previous client,
then enable and bootstrap the original LaunchAgent.

```sh
launchctl enable "gui/$(id -u)/com.heliasar.overseerd"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.heliasar.overseerd.plist"
```
