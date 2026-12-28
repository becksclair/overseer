"""Apply a specific Overseer release through its own Android update flow."""

import argparse
import json
import os
import re
import sys
import time
from urllib.request import urlopen

from android_device import CLI_ERRORS, FocusChanged, resolve, select

APP = "com.heliasar.overseer"
PROMPT = "Update Overseer?"
NOTICE = "Update ready · Install"
RETRY_TAP_SECONDS = 5
INSTALLERS = {
    "com.google.android.packageinstaller",
    "com.android.packageinstaller",
    "com.miui.packageinstaller",
}


def require_idle(device):
    trust = device.shell("dumpsys", "trust")
    if not re.search(r"\(current\):[^\n]*\bdeviceLocked=0\b", trust):
        raise RuntimeError("Cannot confirm that the device is unlocked")
    audio = device.shell("dumpsys", "audio")
    if not re.search(r"Actual mode = MODE_NORMAL\b", audio) or re.search(
        r"Requested mode = MODE_(?!NORMAL)", audio
    ):
        raise RuntimeError("Audio mode is busy or unknown")
    if re.search(r"\bmCallState=[1-9]", device.shell("dumpsys", "telephony.registry")):
        raise RuntimeError("The cellular line is busy")


def next_button(nodes, package, offered):
    labels = {n.get("text", "").strip() for n in nodes if n.get("package") == package}
    if package == APP:
        if offered:
            return None
        if PROMPT in labels:
            if (
                "Open the system installer to apply the signed update from Vesper."
                not in labels
            ):
                raise RuntimeError("Unrecognized update source")
            return select(nodes, APP, **{"resource-id": "android:id/button1"})
        if (
            "Allow Overseer to install signed updates from Vesper on this device."
            in labels
        ):
            raise RuntimeError("Overseer needs one-time install permission")
        return None
    if not offered or package not in INSTALLERS:
        raise RuntimeError(f"Unexpected foreground app: {package}")
    if "Overseer" not in labels:
        return None
    return select(nodes, package, **{"resource-id": "android:id/button1"})


def check_stable(version):
    origin = os.getenv("OVERSEER_UPDATES_ORIGIN", "").rstrip("/")
    if not origin.startswith("https://"):
        raise RuntimeError("Set OVERSEER_UPDATES_ORIGIN to the release HTTPS origin")
    with urlopen(origin + "/stable/android.json", timeout=10) as response:
        if json.load(response).get("versionName") != version:
            raise RuntimeError("The stable Android feed offers a different release")


def installer_launches(device, packages, since):
    events = device.shell(
        "logcat", "-b", "system", "-d", "-T", since, "-s", "ActivityTaskManager:I"
    )
    return [
        line
        for line in events.splitlines()
        if "ActivityTaskManager: START " in line
        and any(
            f"cmp={package}/" in line and f"callingPackage {package} " not in line
            for package in packages
        )
    ]


def verify_installer(device, package, since):
    # Android stages the APK before confirmation, hiding its origin from the final activity.
    launches = installer_launches(device, [package], since)
    if (
        len(launches) != 1
        or f"callingPackage {APP} " not in launches[0]
        or f"dat=content://{APP}.fileprovider/" not in launches[0]
        or "typ=application/vnd.android.package-archive " not in launches[0]
    ):
        raise RuntimeError("Cannot verify that Overseer launched this installer")


def update(device, version, timeout):
    def parts(value):
        if not re.fullmatch(r"\d+\.\d+\.\d+", value):
            raise ValueError(f"Expected a release version, got {value}")
        return tuple(map(int, value.split(".")))

    installed = device.version(APP)
    if parts(installed) > parts(version):
        raise RuntimeError(f"Already on {installed}, refusing to downgrade")
    if installed == version:
        return f"Overseer {version} already installed"
    if int(device.shell("getprop", "ro.build.version.sdk")) < 36:
        raise RuntimeError("Phones below Android 16 no longer receive Overseer updates")
    require_idle(device)

    interactive = (
        device.shell("getprop", "ro.product.manufacturer").casefold() == "xiaomi"
    )
    check_stable(version)

    opened = False
    offered = None
    confirmed_in = None
    tapped_at = -RETRY_TAP_SECONDS
    deadline = time.monotonic() + timeout

    def step():
        nonlocal opened, offered, confirmed_in, tapped_at
        package = device.foreground()
        # A dialog can swallow a tap. Tap again only if the same dialog is still waiting.
        retry = package == (confirmed_in or (APP if offered else None))
        if confirmed_in and not retry:
            return
        if retry and (
            time.monotonic() - tapped_at < RETRY_TAP_SECONDS
            or (package == APP and installer_launches(device, INSTALLERS, offered))
        ):
            return
        try:
            nodes = device.screen()
        except CLI_ERRORS:
            # The screen is often unreadable while the installer shows its progress.
            if confirmed_in:
                return
            raise
        button = next_button(nodes, package, None if package == APP else offered)
        if button is None and not opened:
            # Overseer checks for updates when it resumes, but that closes a prompt already showing.
            device.open(APP)
            opened = True
        elif button is None and package == APP and not offered:
            # A prompt put off for later comes back only from the notice.
            # Several screens carry the notice, and any of them opens it.
            wanted = {"text": NOTICE, "clickable": "true"}
            notices = [n for n in nodes if select([n], APP, **wanted) is not None]
            if notices and time.monotonic() - tapped_at >= RETRY_TAP_SECONDS:
                require_idle(device)
                device.click(notices[0])
                tapped_at = time.monotonic()
            return
        if button is None or button.get("enabled") != "true":
            return
        if button.get("text", "").strip().casefold() != "update":
            if confirmed_in:
                return
            raise RuntimeError("Expected an Update button")
        require_idle(device)
        if package == APP:
            since = device.shell("date", "+%s.%3N")
            if not re.fullmatch(r"\d+\.\d{3}", since):
                raise RuntimeError("Cannot establish a device timestamp")
            device.click(button)
            offered, opened = since, True
        else:
            verify_installer(device, package, offered)
            device.click(button)
            confirmed_in = package
        tapped_at = time.monotonic()
        print(f"Accepted {version} update in {package}", flush=True)

    while time.monotonic() < deadline:
        current = device.version(APP)
        try:
            if current == version:
                require_idle(device)
                device.open(APP)
                if device.foreground() != APP:
                    raise RuntimeError(
                        "Update installed but Overseer did not return to the foreground"
                    )
                return f"Verified Overseer {installed} → {version} and relaunched"
            if current != installed:
                raise RuntimeError(f"Unexpected installed version {current}")
            if not opened and (not interactive or device.foreground() != APP):
                device.open(APP)
                opened = True
            if interactive:
                step()
        except FocusChanged:
            pass
        time.sleep(1)
    raise RuntimeError(
        f"Overseer {version} not verified, last installed version {installed}"
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("target")
    cli.add_argument("version", help="Expected X.Y.Z from stable/android.json")
    cli.add_argument("--timeout", type=int, default=90)
    args = cli.parse_args()
    try:
        print(update(resolve(args.target), args.version, args.timeout))
    except CLI_ERRORS as error:
        sys.exit(str(error))
