"""Start a call in the selected Overseer thread on a paired physical watch."""

import argparse
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import quote


def adb(*args, timeout=10):
    result = subprocess.run(
        ["adb", *args], capture_output=True, text=True, timeout=timeout, check=False
    )
    if result.returncode:
        raise RuntimeError(
            result.stderr.strip() or result.stdout.strip() or "adb failed"
        )
    return result.stdout.strip()


def is_watch(target, hardware_serial):
    if adb("-s", target, "shell", "getprop", "ro.serialno") != hardware_serial:
        return False
    characteristics = adb("-s", target, "shell", "getprop", "ro.build.characteristics")
    return "watch" in characteristics.split(",")


def watch_endpoints(hardware_serial, endpoint, cached):
    if endpoint:
        yield endpoint
        return
    if cached:
        yield cached

    prefix = f"adb-{hardware_serial}-"
    try:
        services = adb("mdns", "services")
    except (RuntimeError, subprocess.TimeoutExpired):
        services = ""
    for line in services.splitlines():
        # Bonjour may append " (2)" while the old port is still advertised.
        fields = line.rsplit(maxsplit=2)
        if (
            len(fields) == 3
            and fields[0].startswith(prefix)
            and fields[1].rstrip(".") == "_adb-tls-connect._tcp"
        ):
            yield fields[2]

    # Disconnecting a transport can remove it from ADB's table while macOS
    # Bonjour continues to resolve the same watch's live SRV record.
    if sys.platform == "darwin":
        with subprocess.Popen(
            ["/usr/bin/dns-sd", "-Z", "_adb-tls-connect._tcp", "local."],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        ) as browse:
            try:
                output, _ = browse.communicate(timeout=2)
            except subprocess.TimeoutExpired:
                browse.terminate()
                output, _ = browse.communicate()
        for line in output.splitlines():
            fields = line.split()
            if len(fields) >= 6 and fields[0].startswith(prefix) and fields[1] == "SRV":
                yield f"{fields[5]}:{fields[4]}"


def resolve_watch(hardware_serial, endpoint, cached=None):
    last_error = "No TLS connect advertisement for this watch"
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        for line in adb("devices").splitlines()[1:]:
            fields = line.rsplit(maxsplit=1)
            if (
                len(fields) == 2
                and fields[1] == "device"
                and not fields[0].startswith("emulator-")
            ):
                try:
                    if is_watch(fields[0], hardware_serial):
                        return fields[0]
                except (RuntimeError, subprocess.TimeoutExpired):
                    continue  # A transport can disappear while discovery catches up.

        tried = set()
        for candidate in watch_endpoints(hardware_serial, endpoint, cached):
            if candidate in tried:
                continue
            tried.add(candidate)
            try:
                result = adb("connect", candidate, timeout=4)
                if not result.startswith(("connected to ", "already connected to ")):
                    last_error = result
                    continue
                if is_watch(candidate, hardware_serial):
                    return candidate
                last_error = (
                    "Connected device does not match the requested physical watch"
                )
                if endpoint:
                    raise ValueError(last_error)
            except (RuntimeError, subprocess.TimeoutExpired) as error:
                last_error = str(error)
        time.sleep(1)
    raise RuntimeError(
        f"Watch debugging transport unavailable ({last_error}). A Wi-Fi disconnect can "
        "turn off Wireless debugging on the watch. Re-enable it if needed. If discovery "
        "still shows a stale port, pass the current connection address with --connect."
    )


def paired_watch(hardware_serial, endpoint):
    cache_dir = Path(os.getenv("XDG_CACHE_HOME") or Path.home() / ".cache") / "overseer"
    cache = cache_dir / ("wear-" + quote(hardware_serial, safe="") + ".endpoint")
    try:
        cached = cache.read_text().strip()
    except OSError:
        cached = None
    target = resolve_watch(hardware_serial, endpoint, cached)
    if ":" in target and target != cached:
        try:
            cache_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            cache.write_text(target + "\n")
        except OSError as error:
            print(
                f"Could not cache the verified watch endpoint: {error}", file=sys.stderr
            )
    return target


def screen(target):
    # The platform dumper writes a status line after the closing XML tag.
    output = adb(
        "-s", target, "exec-out", "uiautomator", "dump", "/dev/tty", timeout=12
    )
    end = output.find("</hierarchy>")
    if end == -1:
        return []
    return list(
        ET.fromstring(
            output[output.index("<hierarchy") : end + len("</hierarchy>")]
        ).iter("node")
    )


def round_screen(nodes, package):
    # RoundColumn exports an orb followed by its controls. The thread picker
    # uses a lazy list and has no orb. Its rows may have arbitrary titles.
    for node in nodes:
        if (
            node.get("package") != package
            or node.get("class") != "android.widget.ScrollView"
        ):
            continue
        children = list(node)
        if not children:
            continue
        orb = children[0]
        if (
            orb.get("class") == "android.view.View"
            and orb.get("clickable") == "false"
            and not len(orb)
        ):
            return children[1:]
    return []


def button_label(node):
    if node.find("./node[@class='android.widget.Button']") is not None:
        text = node.find("./node[@class='android.widget.TextView']")
        if text is not None:
            return text.get("text")
    return None


def tap_control(target, control):
    label = button_label(control)
    if (
        not label
        or control.get("enabled") != "true"
        or control.get("clickable") != "true"
    ):
        raise RuntimeError(f"Watch control is unavailable: {label}")
    bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", control.get("bounds", ""))
    if not bounds:
        raise RuntimeError(f"{label} has no visible bounds")
    x1, y1, x2, y2 = map(int, bounds.groups())
    if x2 <= x1 or y2 <= y1:
        raise RuntimeError(f"{label} is outside the visible screen")
    adb("-s", target, "shell", "input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))


def start_call(target, package):
    def shell(*args):
        return adb("-s", target, "shell", *args)

    def check_lock():
        if re.search(
            r"\(current\):[^\n]*\bdeviceLocked=1\b", shell("dumpsys", "trust")
        ):
            raise RuntimeError(
                "The Mac reached the watch, but its screen is locked. Unlock it and rerun."
            )

    shell("input", "keyevent", "KEYCODE_WAKEUP")
    check_lock()
    launch = shell(
        "am", "start", "-W", "-n", f"{package}/com.heliasar.overseer.wear.WearActivity"
    )
    if "Status: ok" not in launch.splitlines():
        raise RuntimeError(f"Cannot open the watch app: {launch}")
    deadline = time.monotonic() + 30
    pressed = connecting = refreshed = False
    prompted = False
    notice_before_tap = ""
    while time.monotonic() < deadline:
        try:
            nodes = screen(target)
        except (RuntimeError, subprocess.TimeoutExpired, ET.ParseError, ValueError):
            nodes = []
        if any("permissioncontroller" in n.get("package", "") for n in nodes):
            message = "Respond to the app’s permission prompt on the watch."
            if not pressed:
                raise RuntimeError(message)
            if not prompted:
                print(message, file=sys.stderr, flush=True)
                prompted = True
            time.sleep(0.5)
            continue
        if not any(n.get("package") == package for n in nodes):
            check_lock()

        content = round_screen(nodes, package)
        buttons = [node for node in content if button_label(node) is not None]
        labels = [button_label(node) for node in buttons]
        if labels in (["Mute", "End call"], ["Unmute", "End call"]):
            if buttons[0].get("enabled") == "true":
                print(
                    "Watch call connected."
                    if pressed
                    else "Watch call already connected."
                )
                return
            connecting = True
        elif len(buttons) == 2 and buttons[0] is content[0]:
            # ReadyScreen puts the thread-switch button first, the action last.
            if labels[-1] == "Open settings":
                raise RuntimeError("Grant Overseer microphone access on the watch.")
            if labels[-1] == "Start call":
                notice = next(
                    (node.get("text") for node in content[1:-1] if node.get("text")), ""
                )
                if connecting or (pressed and notice and notice != notice_before_tap):
                    detail = f" {notice}" if notice else ""
                    raise RuntimeError(
                        "The call ended before the watch confirmed a connection."
                        + detail
                    )
                if not pressed:
                    notice_before_tap = notice
                    tap_control(target, buttons[-1])
                    pressed = True
                    deadline = time.monotonic() + 45
        elif labels == ["Try again"] and not refreshed and not pressed:
            tap_control(target, buttons[0])
            refreshed = True
        elif (
            labels == ["Refresh threads"] and content[0].get("text") == "No threads yet"
        ):
            raise RuntimeError("Create or open a thread on the paired phone.")
        time.sleep(0.5)
    raise RuntimeError(
        "Start was tapped once but the watch did not confirm a connected call. Inspect the watch."
        if pressed
        else "The watch did not become ready. Check its thread selection, lock and paired phone."
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "watch_serial", help="Watch hardware serial, stable across Wi-Fi reconnects"
    )
    parser.add_argument(
        "--connect", help="Current IP:port from Wireless debugging if mDNS is stale"
    )
    parser.add_argument(
        "--package",
        default="com.heliasar.overseer.dev",
        help="Installed Overseer application ID (default: %(default)s)",
    )
    args = parser.parse_args()
    if not args.watch_serial.strip():
        parser.error("Supply the watch hardware serial")
    if not re.fullmatch(
        r"com\.heliasar\.overseer(?:\.[A-Za-z][A-Za-z0-9_]*)*", args.package
    ):
        parser.error("Supply the application ID of an installed Overseer variant")
    try:
        start_call(paired_watch(args.watch_serial, args.connect), args.package)
    except (
        OSError,
        RuntimeError,
        ValueError,
        subprocess.TimeoutExpired,
        ET.ParseError,
    ) as error:
        sys.exit(str(error))
