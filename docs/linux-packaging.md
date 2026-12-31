# Linux packaging

Overseer builds a self-contained Linux desktop bundle as `Overseer-<version>-linux-<arch>.tar.gz` with the app under `Overseer/` and the bundled daemon at `Overseer/Helpers/overseerd`.

## Local tarball install

Build the app bundle and tarball with `bun run release:linux [--publishable] [--output dist/linux]`. To install it for the current user, add `--install` (optionally with `--install-dir ~/.local/opt/overseer`):

```sh
bun run release:linux --install
```

The installer copies the bundle to `~/.local/opt/overseer`, links `~/.local/bin/overseer`, installs the icon at `~/.local/share/icons/hicolor/512x512/apps/com.heliasar.overseer.png`, and writes `~/.local/share/applications/com.heliasar.overseer.desktop`.

To install a downloaded tarball manually, extract `Overseer/` into `~/.local/opt/overseer`, then link `~/.local/bin/overseer` to `~/.local/opt/overseer/overseer` and install the icon and desktop entry described above.

## Debian/Ubuntu `.deb`

Build the Linux app first, then package its bundle directory:

```sh
bun run release:linux
bun run release:linux:deb -- \
  --app-dir dist/linux/Overseer \
  --version 10.23.0 \
  --arch x64 \
  --output dist/linux/overseer_10.23.0_amd64.deb
```

`--arch` accepts `x64` (default, producing `amd64`) or `arm64`. The package installs the bundle under `/opt/overseer`, links `/usr/bin/overseer`, and installs the icon at `/usr/share/icons/hicolor/512x512/apps/com.heliasar.overseer.png` and the desktop entry at `/usr/share/applications/com.heliasar.overseer.desktop`. Install it with `sudo apt install ./dist/linux/overseer_10.23.0_amd64.deb` (or `sudo dpkg -i ...`).

The packer uses `dpkg-deb --build --root-owner-group` when it is available. On hosts without `dpkg-deb` (such as Arch Linux), it falls back to standard `tar` (`--numeric-owner --owner=0 --group=0`) plus `ar rc` to write the same `debian-binary`, `control.tar.gz`, and `data.tar.gz` archive layout.

## Arch Linux `PKGBUILD`

Generate a `PKGBUILD` for the `overseer-bin` package from a published tarball URL and its SHA-256 checksum:

```sh
sha256sum dist/linux/Overseer-10.23.0-linux-x64.tar.gz
bun run release:linux:pkgbuild -- \
  --version 10.23.0 \
  --sha256 <64-hex-sha256> \
  --url https://example.com/Overseer-10.23.0-linux-x64.tar.gz \
  --arch x64 \
  --output PKGBUILD
```

`--arch` accepts `x64`/`x86_64` (default) or `arm64`/`aarch64`. The generated package installs the same `/opt/overseer`, `/usr/bin/overseer`, icon, and desktop entry layout, and lists `sky-cua`, `grim`, `slurp`, and `wl-clipboard` as optional dependencies. Build and install it with `makepkg -si`.

## Desktop database and icon cache refresh

After changing `.desktop` or icon files, refresh the desktop menus and icon cache (best effort; missing tools or non-zero exits are ignored):

```sh
update-desktop-database ~/.local/share/applications
gtk-update-icon-cache -f -t ~/.local/share/icons/hicolor
```

For system installs, use `/usr/share/applications` and `/usr/share/icons/hicolor` instead. The `.deb` package runs both commands from its `postinst` and `postrm` scripts with `|| true`, and the scripts' exported `refreshLinuxDesktopIntegration({ applicationsDir, iconThemeDir })` helper invokes both with a five-second timeout and returns whether each updated successfully.

## Run the main daemon on a Linux host

A Linux daemon uses development memory unless its launch environment sets `OVERSEER_PRIMARY_HOST=1`. A value in `daemon.env` does not count. The setting opens the owner's production memory queue, so only one host may run with it at a time. Stop the previous host's app and restore its [latest backup](../deploy/vesper/backup/README.md#restore-to-private-scratch) first.

1. **Private home.** Give the daemon a `HOME` of its own, so test runs on the same machine never touch it. Put the ledger at `.local/share/overseer/overseer.sqlite`, with its attachments, `plugin-state`, 1Password and phone passphrase files beside it. Put `daemon.env`, `plugins` and `operator` under `.overseer`, and the learning databases under `.overseer/operator/.overseer-learning`. Set `XDG_DATA_HOME` to `$HOME/.local/share` and `XDG_CONFIG_HOME` to `$HOME/.config` of that home, and leave `OVERSEER_DATABASE` and `OVERSEER_PROJECT_DIR` unset. Change every path that still names the previous host, including the one in `onepassword.json`.
2. **Closed folders.** The daemon closes private folders to its workers only below its own `HOME`. Close the account's real ones, such as `~/.ssh` and browser profiles, in the service itself, for example with `InaccessiblePaths=` in systemd. Set `SKY_CUA_ROOT` so photos can be processed. HEIC photos need `heif-dec` and PDFs need `pdftotext`.
3. **Start.** Run `overseerd --desktop-owned` from the whole `Overseer` bundle, in `~/.overseer`, with a fresh `OVERSEER_DESKTOP_INSTANCE`. It stops when its standard input closes. The first start marks the ledger, which from then on refuses to open without the setting.
4. **Address.** Publish the loopback port to the tailnet with `tailscale serve` and set `OVERSEER_PUBLIC_ORIGIN` to that address. To reach the daemon without Tailscale as well, also set [`OVERSEER_INTERNET_ORIGIN`](architecture/desktop-interaction-and-enrollment.md#two-addresses).
5. **Phones.** Each phone remembers its computer’s address. On the phone, open **Settings → Pairing → Revoke this phone** and confirm. If the computer can’t be reached, confirm again to forget it on the phone. Either choice discards unsent work. Android permissions and roles stay in place. After a local removal, remove the old entry on the previous computer and on any copy of its device list to avoid duplicate notifications.

   On the new computer, open **Settings → Paired devices**. Scan the QR or choose **Copy pairing code**, then **Enter pairing code** on Android, paste the entire code and tap **Connect**. On a headless server use the complete `payload` string from the admin endpoint `POST /v1/android/enrollment-tickets`. Keep it private. Each code works once and expires in five minutes.

   Check the phone line settings on the new computer. Where `fullLineDeviceId` or `outboundCompanionDeviceId` still names the previous entry, choose the new one. These settings take precedence over `OVERSEER_PHONE_LINE_DEVICE_ID`, which also needs the new ID if set.

6. **Plugins.** A plugin's permission belongs to the folder it was enabled in, so enable each one again. Sign in again where the previous host renewed the sign-in after the backup.
