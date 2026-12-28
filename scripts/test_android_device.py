"""Offline checks for authorized target selection, UI input and signed updates."""

import os
import subprocess
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import Mock, call, patch
from xml.etree import ElementTree as ET

import android_device as android
from android_update import APP, next_button, require_idle, update, verify_installer

INSTALLER = "com.google.android.packageinstaller"
HOST = "192.0.2.1"
ADDRESS = HOST + ":12345"
PROFILE = {"serial": "TEST", "address": ADDRESS, "via": HOST}


class Targets(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = patch.dict(os.environ, XDG_CONFIG_HOME=directory.name)
        env.start()
        self.addCleanup(env.stop)
        android.save_profile(android.profile("phone"), PROFILE)

    def test_explicit_bind_only(self):
        self.assertEqual(android.profile("phone").stat().st_mode & 0o777, 0o600)
        with self.assertRaises(FileExistsError):
            android.save_profile(android.profile("phone"), {})
        with self.assertRaises(ValueError):
            android.profile("../phone")
        with (
            patch.object(
                android, "adb", return_value="USB unauthorized transport_id:4"
            ),
            self.assertRaisesRegex(RuntimeError, "authorized"),
        ):
            android.bind("tablet", "USB", None)

    @patch.object(android, "adb")
    def test_reused_address(self, adb):
        adb.side_effect = [f"{ADDRESS} device product:fake transport_id:3", "OTHER"]
        with self.assertRaisesRegex(RuntimeError, "serial mismatch"):
            android.resolve("phone")
        adb.assert_called_with("-t", "3", "shell", "getprop ro.serialno")

    @patch.object(android, "adb")
    def test_rediscover_port_keep_route(self, adb):
        services = (
            "adb-OTHER-id _adb-tls-connect._tcp 192.0.2.2:9876\n"
            "adb-TEST-id _adb-tls-pairing._tcp 192.0.2.3:1111\n"
            "adb-TEST-id (2) _adb-tls-connect._tcp 192.0.2.3:54321"
        )
        live = HOST + ":54321"
        adb.side_effect = [
            "",
            services,
            "connected",
            f"{live} device transport_id:7",
            "TEST",
        ]
        self.assertEqual(android.resolve("phone").transport, "7")
        adb.assert_any_call("connect", live, timeout=5)

    @patch.object(android, "adb")
    def test_attached_rotated_port_without_mdns(self, adb):
        adb.side_effect = [
            f"adb-TEST-id device transport_id:3\n{HOST}:42222 device transport_id:2\n{HOST}:34444 device transport_id:4",
            "OTHER",
            "TEST",
        ]
        self.assertEqual(android.resolve("phone").transport, "4")

    @patch.object(android, "adb")
    def test_manual_reconnect_without_route_pin(self, adb):
        android.save_profile(android.profile("unpinned"), {**PROFILE, "via": None})
        address = "192.0.2.2:34444"
        adb.side_effect = [
            f"{address} device transport_id:4",
            "TEST",
        ]
        self.assertEqual(android.resolve("unpinned").address, address)
        adb.assert_called_with("-t", "4", "shell", "getprop ro.serialno")

    @patch.object(android, "adb")
    def test_stale_transports_do_not_mask_verified_target(self, adb):
        adb.side_effect = [
            f"{ADDRESS} device transport_id:1\n{HOST}:42222 device transport_id:2\n{HOST}:34444 device transport_id:4",
            subprocess.TimeoutExpired("adb", 12),
            "",
            "TEST",
        ]
        self.assertEqual(android.resolve("phone").transport, "4")

    @patch.object(android, "adb")
    def test_route_pin_excludes_other_attached_hosts(self, adb):
        adb.side_effect = [
            "192.0.2.2:34444 device transport_id:4",
            "",
            RuntimeError("Connection refused"),
        ]
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            android.resolve("phone")
        adb.assert_called_with("connect", ADDRESS, timeout=5)


def button(package, label="Update"):
    return ET.Element(
        "node",
        package=package,
        text=label,
        enabled="true",
        clickable="true",
        bounds="[3,4][17,20]",
        **{"resource-id": "android:id/button1"},
    )


def prompt():
    return [
        ET.Element("node", package=APP, text="Update Overseer?"),
        ET.Element(
            "node",
            package=APP,
            text="Open the system installer to apply the signed update from Vesper.",
        ),
        button(APP),
    ]


def confirm(package=INSTALLER, title="Overseer"):
    return [ET.Element("node", package=package, text=title), button(package)]


class Controls(unittest.TestCase):
    def test_dump_and_password(self):
        nodes = android.parse_screen(
            'noise<hierarchy><node package="example" text="secret" password="true"/></hierarchy>status'
        )
        self.assertEqual(android.summary(nodes[0]), {"package": "example"})
        with self.assertRaises(RuntimeError):
            android.parse_screen("Killed")

    def test_unique_visible_match(self):
        hidden = button(APP)
        hidden.set("visible-to-user", "false")
        match = button(APP)
        self.assertIs(
            android.select([hidden, match, button(INSTALLER)], APP, text="Update"),
            match,
        )
        with self.assertRaisesRegex(RuntimeError, "Ambiguous"):
            android.select([match, button(APP)], APP, text="Update")

    @patch.object(android, "adb")
    def test_click_checks_bounds_and_foreground(self, adb):
        device = android.Device("USB", "2")
        node = button(APP)
        adb.return_value = "mCurrentFocus=Window{f u0 other/.Activity}"
        with self.assertRaisesRegex(RuntimeError, "Focus changed"):
            device.click(node)
        self.assertEqual(adb.call_count, 1)
        adb.return_value = (
            f"mCurrentFocus=null\nmCurrentFocus=Window{{f u0 {APP}/.Activity}}"
        )
        device.click(node)
        adb.assert_called_with("-t", "2", "shell", "input tap 10 12")
        for key, value in [
            ("bounds", "[0,0][0,0]"),
            ("enabled", "false"),
            ("clickable", "false"),
        ]:
            node = button(APP)
            node.set(key, value)
            with self.assertRaises(RuntimeError):
                device.click(node)


LAUNCH = (
    f"ActivityTaskManager: START u0 {{dat=content://{APP}.fileprovider/... "
    f"typ=application/vnd.android.package-archive cmp={INSTALLER}/.InstallStart}} "
    f"callingPackage {APP} (rr=1)"
)
TRUST = "User (current): deviceLocked=0"
AUDIO = "Actual mode = MODE_NORMAL"


class Release(unittest.TestCase):
    def test_call_or_lock(self):
        for state in [
            ("locked",),
            (TRUST, ""),
            (TRUST, AUDIO + " Requested mode = MODE_IN_CALL"),
            (TRUST, AUDIO, "mCallState=0\nmCallState=1"),
        ]:
            device = Mock()
            device.shell.side_effect = state
            with self.assertRaises(RuntimeError):
                require_idle(device)

    def test_no_downgrade_or_duplicate(self):
        device = Mock()
        device.version.return_value = "1.2.3"
        self.assertIn("already installed", update(device, "1.2.3", 1))
        with self.assertRaisesRegex(RuntimeError, "downgrade"):
            update(device, "1.2.2", 1)
        device.open.assert_not_called()
        device.click.assert_not_called()

    def test_unsupported_phone_never_opens_updater(self):
        device = Mock()
        device.version.return_value = "1.2.2"
        device.shell.return_value = "35"
        with self.assertRaisesRegex(RuntimeError, "Android 16"):
            update(device, "1.2.3", 60)
        device.open.assert_not_called()

    def test_unrelated_or_unexpected_dialog(self):
        for nodes, package, offered in [
            (prompt()[::2], APP, False),
            (confirm(), INSTALLER, False),
            (confirm("other"), "other", True),
        ]:
            with self.assertRaises(RuntimeError):
                next_button(nodes, package, offered)
        self.assertIsNone(next_button(confirm(title="Other"), INSTALLER, True))

    @patch("android_update.time.sleep")
    @patch("android_update.require_idle")
    @patch("android_update.check_stable")
    def test_verified_upgrade(self, stable, idle, sleep):
        device = Mock()
        device.shell.side_effect = ["36", "Xiaomi", "100.010", LAUNCH]
        device.version.side_effect = ["1.2.2"] * 4 + ["1.2.3"]
        device.foreground.side_effect = ["launcher", APP, APP, INSTALLER, APP]
        device.screen.side_effect = [prompt(), confirm()]
        self.assertIn("relaunched", update(device, "1.2.3", 60))
        self.assertEqual(
            [c.args[0].get("package") for c in device.click.call_args_list],
            [APP, INSTALLER],
        )

    def run_prompted_update(self, screens, launches, confirmations=1):
        """Drive the prompts on a fake clock that advances one second per sleep."""
        clock, state = [0.0], {"screen": 0}
        device = Mock()

        def shell(*args):
            if args == ("getprop", "ro.build.version.sdk"):
                return "36"
            if args[0] == "getprop":
                return "Xiaomi"
            if args[0] == "date":
                return "100.010"
            return launches() if callable(launches) else launches

        def foreground():
            package = screens[min(state["screen"], len(screens) - 1)][0]
            if package is None:
                state["screen"] += 1
                raise android.FocusChanged("No focused Android app")
            return package

        def screen():
            nodes = screens[min(state["screen"], len(screens) - 1)][1]
            state["screen"] += 1
            if isinstance(nodes, Exception):
                raise nodes
            return nodes

        def version(_):
            taps = [c.args[0].get("package") for c in device.click.call_args_list]
            return "1.2.3" if taps.count(INSTALLER) >= confirmations else "1.2.2"

        device.shell.side_effect = shell
        device.foreground.side_effect = foreground
        device.screen.side_effect = screen
        device.version.side_effect = version
        with (
            patch("android_update.require_idle"),
            patch("android_update.check_stable"),
            patch("android_update.time.monotonic", lambda: clock[0]),
            patch(
                "android_update.time.sleep",
                lambda s: clock.__setitem__(0, clock[0] + s),
            ),
        ):
            try:
                result = update(device, "1.2.3", 30)
            except RuntimeError as error:
                result = str(error)
        self.opened = device.open.call_count
        self.clicked = [c.args[0] for c in device.click.call_args_list]
        return result, [node.get("package") for node in self.clicked]

    def test_open_app_is_reopened_only_without_a_prompt(self):
        update_flow = [(APP, prompt()), (INSTALLER, confirm()), (APP, [])]
        for screens, opened in [(update_flow, 1), ([(APP, [])] + update_flow, 2)]:
            result, taps = self.run_prompted_update(screens, LAUNCH)
            self.assertIn("relaunched", result)
            self.assertEqual(taps, [APP, INSTALLER])
            self.assertEqual(self.opened, opened)  # The last one is the relaunch.

    def test_postponed_prompt_is_reopened_from_the_notice(self):
        notice = button(APP, "Update ready · Install")
        del notice.attrib["resource-id"]
        quote = ET.Element("node", package=APP, text="Update ready · Install")
        update_flow = [(APP, prompt()), (INSTALLER, confirm()), (APP, [])]
        result, taps = self.run_prompted_update(
            [(APP, [quote, notice, notice])] * 3 + update_flow, LAUNCH
        )
        self.assertIn("relaunched", result)
        self.assertEqual(taps, [APP, APP, INSTALLER])
        self.assertIs(self.clicked[0], notice)

    def test_lost_tap_is_retried(self):
        history = iter(["", LAUNCH])
        result, taps = self.run_prompted_update(
            [(APP, prompt()), (APP, prompt()), (INSTALLER, confirm()), (APP, [])],
            lambda: next(history),
        )
        self.assertIn("relaunched", result)
        self.assertEqual(taps, [APP, APP, INSTALLER])

    def test_dismissed_installer_is_not_reopened(self):
        result, taps = self.run_prompted_update([(APP, prompt())], LAUNCH)
        self.assertIn("not verified", result)
        self.assertEqual(taps, [APP])

    def test_late_installer_after_prompt_closed_is_accepted(self):
        history = iter(["", LAUNCH])
        result, taps = self.run_prompted_update(
            [(APP, prompt()), (APP, []), (INSTALLER, confirm()), (APP, [])],
            lambda: next(history),
        )
        self.assertIn("relaunched", result)
        self.assertEqual(taps, [APP, INSTALLER])

    def test_lost_installer_tap_is_retried(self):
        waiting = (INSTALLER, confirm())
        result, taps = self.run_prompted_update(
            [(APP, prompt()), waiting, waiting, (APP, [])], LAUNCH, confirmations=2
        )
        self.assertIn("relaunched", result)
        self.assertEqual(taps, [APP, INSTALLER, INSTALLER])

    def test_running_installer_is_left_alone(self):
        for after in [
            (INSTALLER, RuntimeError("No accessible Android UI hierarchy")),
            (INSTALLER, [button(INSTALLER, "Done")]),
            (INSTALLER, confirm()[:1] + [button(INSTALLER, "Open")]),
            ("launcher", []),
            (APP, prompt()),
        ]:
            result, taps = self.run_prompted_update(
                [(APP, prompt()), (INSTALLER, confirm()), after],
                LAUNCH,
                confirmations=2,
            )
            self.assertIn("not verified", result)
            self.assertEqual(taps, [APP, INSTALLER])

    def test_window_switch_without_focus(self):
        result, taps = self.run_prompted_update(
            [
                (None, []),
                (APP, prompt()),
                (None, []),
                (INSTALLER, confirm()),
                (None, []),
                (APP, []),
            ],
            LAUNCH,
        )
        self.assertIn("relaunched", result)
        self.assertEqual(taps, [APP, INSTALLER])

    @patch("android_update.time.sleep")
    @patch("android_update.require_idle")
    @patch("android_update.check_stable")
    def test_silent_upgrade(self, stable, idle, sleep):
        device = Mock()
        device.shell.side_effect = ["37", "samsung"]
        device.version.side_effect = ["1.2.2", "1.2.2", "1.2.3"]
        device.foreground.return_value = APP
        self.assertIn("relaunched", update(device, "1.2.3", 60))
        device.screen.assert_not_called()
        device.click.assert_not_called()

        device.gesture.assert_not_called()
        # Once to trigger the update check, once to relaunch.
        self.assertEqual(device.open.call_args_list, [call(APP)] * 2)
        stable.assert_called_once_with("1.2.3")

    def test_installer_provenance(self):
        for history in [
            "",
            LAUNCH.replace("callingPackage " + APP, "callingPackage other"),
            LAUNCH.replace(APP + ".fileprovider", "other.provider"),
            LAUNCH + "\n" + LAUNCH,
        ]:
            device = Mock()
            device.shell.return_value = history
            with self.assertRaisesRegex(RuntimeError, "launched"):
                verify_installer(device, INSTALLER, "100.010")

    @patch.dict(os.environ, OVERSEER_UPDATES_ORIGIN="https://updates.example.org")
    @patch("android_update.urlopen")
    @patch("android_update.require_idle")
    def test_unexpected_stable_never_opens_app(self, idle, urlopen):
        device = Mock()
        device.version.return_value = "1.2.2"
        device.shell.side_effect = ["36", "Xiaomi"]
        urlopen.return_value.__enter__.return_value.read.return_value = (
            b'{"versionName":"1.3.0"}'
        )
        with self.assertRaisesRegex(RuntimeError, "different release"):
            update(device, "1.2.3", 10)
        device.open.assert_not_called()
        device.gesture.assert_not_called()
