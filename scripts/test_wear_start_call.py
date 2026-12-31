"""Physical watch discovery and call UI transitions."""

import importlib
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import patch
from xml.etree import ElementTree as ET

launcher = importlib.import_module("wear-start-call")
HARDWARE = "TESTWATCH"
SERVICE = "adb-TESTWATCH-instance"
STALE = "192.0.2.1:35947"
LIVE = "192.0.2.1:40713"
ALIAS = f"{SERVICE} (2)._adb-tls-connect._tcp"


class WatchDiscoveryTest(unittest.TestCase):
    def test_verified_endpoint_survives_between_invocations(self):
        with (
            TemporaryDirectory() as cache_dir,
            patch.dict(launcher.os.environ, XDG_CACHE_HOME=cache_dir),
            patch.object(launcher, "resolve_watch", return_value=LIVE) as resolve,
        ):
            launcher.paired_watch(HARDWARE, LIVE)
            launcher.paired_watch(HARDWARE, None)
            resolve.assert_called_with(HARDWARE, None, LIVE)

    def test_mac_bonjour_when_adb_has_forgotten_the_watch(self):
        zone = (
            f"{SERVICE}\\032(2)._adb-tls-connect._tcp SRV 0 0 40713 watch.local. ; target\n"
            "adb-PHONE-abc._adb-tls-connect._tcp SRV 0 0 1234 phone.local.\n"
        )
        with (
            patch.object(launcher.sys, "platform", "darwin"),
            patch.object(
                launcher, "adb", side_effect=RuntimeError("unknown host service")
            ),
            patch.object(launcher.subprocess, "Popen") as popen,
        ):
            popen.return_value.__enter__.return_value.communicate.return_value = (
                zone,
                None,
            )
            self.assertEqual(
                list(launcher.watch_endpoints(HARDWARE, None, None)),
                ["watch.local.:40713"],
            )

    def test_reconnect_tries_second_advertisement_after_refusal(self):
        services = "\n".join(
            (
                f"{SERVICE}\t_adb-tls-connect._tcp\t{STALE}",
                f"{SERVICE} (2)\t_adb-tls-connect._tcp\t{LIVE}",
            )
        )
        responses = {
            ("devices",): "List of devices attached\n",
            ("mdns", "services"): services,
            ("connect", STALE): f"failed to connect to '{STALE}': Connection refused",
            ("connect", LIVE): f"connected to {LIVE}",
            ("-s", LIVE, "shell", "getprop", "ro.serialno"): HARDWARE,
            ("-s", LIVE, "shell", "getprop", "ro.build.characteristics"): "watch",
        }

        def adb(*args, **kwargs):
            return responses[args]

        with (
            patch.object(launcher, "adb", side_effect=adb),
            patch.object(
                launcher.time, "sleep", side_effect=AssertionError("Skipped live port")
            ),
        ):
            self.assertEqual(launcher.resolve_watch(HARDWARE, None), LIVE)

    def test_already_connected_alias_keeps_its_full_name(self):
        with (
            patch.object(
                launcher,
                "adb",
                side_effect=[f"List of devices attached\n{ALIAS}\tdevice"],
            ),
            patch.object(launcher, "is_watch", return_value=True) as verify,
        ):
            self.assertEqual(launcher.resolve_watch(HARDWARE, None), ALIAS)
            verify.assert_called_once_with(ALIAS, HARDWARE)


def text_node(text):
    return ET.Element("node", {"class": "android.widget.TextView", "text": text})


def button(text, bounds="[10,20][30,40]", enabled=True):
    control = ET.Element(
        "node",
        {
            "class": "android.view.View",
            "enabled": str(enabled).lower(),
            "clickable": "true",
            "bounds": bounds,
        },
    )
    control.append(text_node(text))
    ET.SubElement(control, "node", {"class": "android.widget.Button"})
    return control


def page(*nodes):
    column = ET.Element(
        "node", {"package": "watch.app", "class": "android.widget.ScrollView"}
    )
    ET.SubElement(column, "node", {"class": "android.view.View", "clickable": "false"})
    column.extend(nodes)
    return (
        "<hierarchy>"
        + ET.tostring(column, encoding="unicode")
        + "</hierarchy>UI hierarchy dumped"
    )


def call_page(connected):
    return page(
        text_node("Listening"),
        text_node("Listening" if connected else "Connecting…"),
        button("Mute", enabled=connected),
        button("End call"),
    )


class WatchCallTest(unittest.TestCase):
    def run_pages(self, pages, *, locked=False):
        self.commands = []
        pages = iter(pages)

        def adb(*args, **kwargs):
            self.commands.append(args)
            if "uiautomator" in args:
                output = next(pages)
                if isinstance(output, Exception):
                    raise output
                return output
            if "trust" in args:
                return f"(current): deviceLocked={int(locked)}"
            return "Status: ok" if "am" in args else ""

        with (
            patch.object(launcher, "adb", side_effect=adb),
            patch.object(launcher.time, "sleep"),
            patch("builtins.print") as report,
        ):
            launcher.start_call("watch", "watch.app")
        return report.call_args.args[0]

    def test_waits_for_phone_and_confirms_enabled_mute(self):
        ready = page(text_node("Kate"), button("Start call"), button("Messages", "[0,0][10,10]"))
        result = self.run_pages(
            [
                page(text_node("Phone unavailable"), button("Try again")),
                page(text_node("Connecting to phone…")),
                ready,
                RuntimeError("could not get idle state"),
                ready,
                call_page(False),
                call_page(True),
            ]
        )
        self.assertEqual(result, "Watch call connected.")
        self.assertEqual(
            [cmd[-2:] for cmd in self.commands if "tap" in cmd],
            [("20", "30"), ("20", "30")],
        )
        self.assertEqual(sum("uiautomator" in cmd for cmd in self.commands), 7)

    def test_quick_offer_failure_reports_watch_notice_without_redial(self):
        with self.assertRaisesRegex(RuntimeError, "Phone could not reach"):
            self.run_pages(
                [
                    page(text_node("Kate"), button("Start call"), button("Messages")),
                    page(
                        text_node("Kate"),
                        text_node("Phone could not reach this conversation."),
                        button("Start call"), button("Messages"),
                    ),
                ]
            )
        self.assertEqual(sum("tap" in cmd for cmd in self.commands), 1)

    def test_already_active_does_not_redial(self):
        self.assertEqual(
            self.run_pages([call_page(True)]), "Watch call already connected."
        )
        self.assertFalse(any("tap" in cmd for cmd in self.commands))

    def test_existing_connecting_call_that_ends_is_not_restarted(self):
        with self.assertRaisesRegex(RuntimeError, "call ended"):
            self.run_pages(
                [call_page(False), page(text_node("Kate"), button("Start call"), button("Messages"))]
            )
        self.assertFalse(any("tap" in cmd for cmd in self.commands))

    def test_first_call_permission_prompt_waits_for_wearer_without_redial(self):
        prompt = (
            '<hierarchy><node package="com.android.permissioncontroller"/></hierarchy>'
        )
        result = self.run_pages(
            [
                page(text_node("Kate"), button("Start call"), button("Messages")),
                prompt,
                prompt,
                call_page(True),
            ]
        )
        self.assertEqual(result, "Watch call connected.")
        self.assertEqual(sum("tap" in cmd for cmd in self.commands), 1)

    def test_lock_and_mic_consent(self):
        with self.assertRaisesRegex(RuntimeError, "locked"):
            self.run_pages([], locked=True)
        self.assertFalse(any("am" in cmd for cmd in self.commands))
        with self.assertRaisesRegex(RuntimeError, "permission prompt"):
            self.run_pages(
                [
                    '<hierarchy><node package="com.android.permissioncontroller"/></hierarchy>'
                ]
            )
        self.assertFalse(any("tap" in cmd for cmd in self.commands))
        with self.assertRaisesRegex(RuntimeError, "microphone"):
            self.run_pages([page(text_node("Kate"), button("Open settings"), button("Messages"))])
        self.assertFalse(any("tap" in cmd for cmd in self.commands))

    def test_wrong_explicit_device_is_rejected(self):
        with (
            patch.object(
                launcher,
                "adb",
                side_effect=[
                    "List of devices attached",
                    "connected to test",
                    HARDWARE,
                    "phone",
                ],
            ),
            self.assertRaisesRegex(ValueError, "does not match"),
        ):
            launcher.resolve_watch(HARDWARE, "test")


if __name__ == "__main__":
    unittest.main()
