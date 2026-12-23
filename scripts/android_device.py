"""Control a specific, already authorized Android device with platform-tools."""

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path

TCP_ADDRESS = re.compile(r"(?:[\w.-]+|\[[^\]\s]+\]):\d+")


def adb(*args, timeout=12, binary=False):
    result = subprocess.run(
        ["adb", *args], check=False, capture_output=True, timeout=timeout
    )
    if result.returncode:
        raise RuntimeError(
            (result.stderr or result.stdout).decode(errors="replace").strip()
            or "ADB failed"
        )
    return result.stdout if binary else result.stdout.decode().strip()


def transports():
    found = {}
    for line in adb("devices", "-l").splitlines():
        match = re.fullmatch(r"(.+?)\s+device\s+.*\btransport_id:(\d+)\s*", line)
        if match:
            found[match[1]] = match[2]
    return found


def endpoints(services, serial, via=None):
    for line in services.splitlines():
        fields = line.rsplit(maxsplit=2)
        if (
            len(fields) == 3
            and fields[0].startswith(f"adb-{serial}-")
            and fields[1].rstrip(".") == "_adb-tls-connect._tcp"
        ):
            host, _, port = fields[2].rpartition(":")
            if host and port.isdecimal() and 0 < int(port) <= 65535:
                yield f"{via or host}:{port}"


def profile(name):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", name):
        raise ValueError("Use a simple target name")
    config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    return config / "overseer" / "adb-targets" / (name + ".json")


def save_profile(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(path, "x", encoding="utf-8", opener=private_open) as file:
        json.dump(data, file, indent=2)
        file.write("\n")


def private_open(path, flags):
    return os.open(path, flags, 0o600)


def parse_screen(output):
    # uiautomator appends a status message after the XML on /dev/tty.
    start, end = output.find("<hierarchy"), output.find("</hierarchy>")
    if start == -1 or end < start:
        raise RuntimeError(
            "No accessible Android UI hierarchy. Check for another automation session or use a screenshot."
        )
    return list(ET.fromstring(output[start : end + len("</hierarchy>")]).iter("node"))


def center(node):
    bounds = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    if bounds:
        left, top, right, bottom = map(int, bounds.groups())
        if left < right and top < bottom:
            return (left + right) // 2, (top + bottom) // 2
    raise RuntimeError("Control has no visible bounds")


def select(nodes, package, **attrs):
    matches = [
        n
        for n in nodes
        if n.get("visible-to-user") != "false"
        and n.get("package") == package
        and all(n.get(k) == v for k, v in attrs.items())
    ]
    if len(matches) > 1:
        raise RuntimeError("Ambiguous selector, refine the label or resource ID")
    return matches[0] if matches else None


class FocusChanged(RuntimeError):
    """Focus is moving, which is normal for a moment while Android switches windows."""


@dataclass(frozen=True)
class Device:
    address: str
    transport: str

    def run(self, *args, **kwargs):
        return adb("-t", self.transport, *args, **kwargs)

    def shell(self, *args):
        return self.run("shell", shlex.join(map(str, args)))

    def serial(self):
        value = self.shell("getprop", "ro.serialno")
        if not value or value.lower() == "unknown":
            raise RuntimeError("No hardware serial for this target")
        return value

    def foreground(self):
        windows = self.shell("dumpsys", "window", "displays")
        match = re.search(r"mCurrentFocus=Window\{[^}\n]*?\s([\w.]+)/", windows)
        if not match:
            raise FocusChanged("No focused Android app")
        return match[1]

    def version(self, package):
        info = self.shell("dumpsys", "package", package)
        match = re.search(r"^\s*versionName=(\S+)", info, re.MULTILINE)
        if not match:
            raise RuntimeError(f"No installed version for {package}")
        return match[1]

    def screen(self):
        return parse_screen(self.run("exec-out", "uiautomator", "dump", "/dev/tty"))

    def open(self, package):
        if not re.fullmatch(r"[\w.]+", package):
            raise ValueError("Expected an Android package ID")
        launcher = (
            "-a",
            "android.intent.action.MAIN",
            "-c",
            "android.intent.category.LAUNCHER",
        )
        resolved = self.shell(
            "cmd", "package", "resolve-activity", "--brief", *launcher, package
        ).splitlines()
        if not resolved or not resolved[-1].startswith(package + "/"):
            raise RuntimeError(f"No launcher for {package}")
        result = self.shell("am", "start", "-W", *launcher, "-n", resolved[-1])
        if "Status: ok" not in result.splitlines():
            raise RuntimeError(f"Android could not launch {package}")

    def gesture(self, package, *args):
        if self.foreground() != package:
            raise FocusChanged(f"Focus changed, refusing input outside {package}")
        self.shell("input", *args)

    def click(self, node):
        if node.get("enabled") != "true" or node.get("clickable") != "true":
            raise RuntimeError("Control is disabled or not clickable")
        self.gesture(node.get("package"), "tap", *center(node))

    def wait(self, package, attrs, seconds):
        deadline = time.monotonic() + seconds
        while True:
            node = select(self.screen(), package, **attrs)
            if node is not None and node.get("enabled") == "true":
                return node
            if time.monotonic() >= deadline:
                raise RuntimeError(f"Control not available in {package}")
            time.sleep(0.35)


def bind(name, address, via):
    if via and not re.fullmatch(r"[a-zA-Z0-9][\w.-]*", via):
        raise ValueError("Expected a DNS name or IPv4 address")
    attached = transports()
    if address not in attached:
        raise RuntimeError("Pick an authorized target from adb devices -l")
    device = Device(address, attached[address])
    if via and not address.startswith(via + ":"):
        raise ValueError("Bind the already connected --via host:port transport")
    save_profile(
        profile(name), {"serial": device.serial(), "address": address, "via": via}
    )
    return device


def resolve(name):
    path = profile(name)
    data = json.loads(path.read_text())
    serial, address, via = data["serial"], data["address"], data["via"]
    attached = transports()

    def verify(candidate, *, saved=False):
        device = Device(candidate, attached[candidate])
        try:
            actual_serial = device.serial()
        except (RuntimeError, subprocess.TimeoutExpired):
            return None
        if actual_serial == serial:
            return device
        if saved:
            raise RuntimeError(
                f"Hardware serial mismatch for {name}, refusing to continue"
            )
        return None

    if address in attached and (device := verify(address, saved=True)):
        return device
    for candidate in attached:
        if candidate == address:
            continue
        if via:
            matches = candidate.startswith(via + ":")
        else:
            matches = (
                candidate == serial
                or candidate.startswith(f"adb-{serial}-")
                or TCP_ADDRESS.fullmatch(candidate)
            )
        if matches and (device := verify(candidate)):
            return device

    try:
        services = adb("mdns", "services")
    except (RuntimeError, subprocess.TimeoutExpired):
        services = ""
    candidates = list(endpoints(services, serial, via))
    if TCP_ADDRESS.fullmatch(address):
        candidates.append(address)
    for candidate in dict.fromkeys(candidates):
        if candidate not in attached:
            try:
                adb("connect", candidate, timeout=5)
            except (RuntimeError, subprocess.TimeoutExpired):
                continue
            attached = transports()
        if candidate in attached and (
            device := verify(candidate, saved=candidate == address)
        ):
            return device
    raise RuntimeError(
        f"{name} unavailable. Check Wireless debugging or reconnect the authorized target."
    )


def summary(node):
    keys = ["package", "resource-id", "bounds", "enabled", "clickable", "checked"]
    if node.get("password") != "true":
        keys.extend(["text", "content-desc"])
    return {key: node.get(key) for key in keys if node.get(key)}


CLI_ERRORS = (
    OSError,
    ValueError,
    RuntimeError,
    subprocess.TimeoutExpired,
    ET.ParseError,
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", help="Local target name")
    commands = parser.add_subparsers(dest="action", required=True)
    add = commands.add_parser(
        "bind", help="Save an authorized adb devices -l address once"
    )
    add.add_argument("address")
    add.add_argument("--via", help="Keep using this host even if mDNS reports a LAN IP")
    commands.add_parser("status").add_argument("--package")
    commands.add_parser("open").add_argument("package")
    commands.add_parser("ui")
    commands.add_parser("screenshot").add_argument("path", type=Path)
    for action in ("click", "wait"):
        select_args = commands.add_parser(action)
        select_args.add_argument("package")
        select_args.add_argument("--text")
        select_args.add_argument("--id")
        select_args.add_argument("--description")
        select_args.add_argument("--timeout", type=int, default=10)
    for action, count in (("tap", 2), ("swipe", 4)):
        gesture = commands.add_parser(action)
        gesture.add_argument("package")
        gesture.add_argument("coordinates", type=int, nargs=count)
    key = commands.add_parser("key")
    keys = (
        "BACK HOME WAKEUP ENTER TAB DPAD_UP DPAD_DOWN DPAD_LEFT DPAD_RIGHT DPAD_CENTER"
    )
    key.add_argument("name", choices=keys.split())
    args = parser.parse_args()
    action = args.action
    if action == "bind":
        device = bind(args.target, args.address, args.via)
        print(f"Bound {args.target} to {device.address}")
        return
    device = resolve(args.target)
    if action == "status":
        status = {
            "address": device.address,
            "model": device.shell("getprop", "ro.product.model"),
            "foreground": device.foreground(),
            "version": device.version(args.package) if args.package else None,
        }
        print(json.dumps(status))
    elif action == "open":
        device.open(args.package)
    elif action == "ui":
        print(json.dumps([summary(n) for n in device.screen()], ensure_ascii=False))
    elif action == "screenshot":
        data = device.run("exec-out", "screencap", "-p", binary=True)
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            raise RuntimeError("Android did not return a PNG")
        with open(args.path, "xb", opener=private_open) as file:
            file.write(data)
    elif action in ("click", "wait"):
        attrs = {
            k: v
            for k, v in {
                "text": args.text,
                "resource-id": args.id,
                "content-desc": args.description,
            }.items()
            if v
        }
        if not attrs:
            parser.error("Choose --text, --description or --id")
        node = device.wait(args.package, attrs, args.timeout)
        if action == "click":
            device.click(node)
        else:
            print(json.dumps(summary(node), ensure_ascii=False))
    elif action == "key":
        device.shell("input", "keyevent", "KEYCODE_" + args.name)
    else:
        device.gesture(args.package, action, *args.coordinates)


if __name__ == "__main__":
    try:
        main()
    except CLI_ERRORS as error:
        sys.exit(str(error))
