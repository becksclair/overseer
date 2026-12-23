"""Small geometric and protocol checks. No device, profile or installed app."""

import json
import math
import os
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np
from sim import FX, FY, SOCKET, Camera, Motor, Scene, covered, projection, reproject

HERE = Path(__file__).resolve().parent


class Optics(unittest.TestCase):
    def test_native(self):
        image = np.arange(640 * 480, dtype=np.uint8).reshape((480, 640))
        self.assertTrue(covered(projection(640, 480, FX, FY, 0, 0), 640, 480))
        np.testing.assert_array_equal(reproject(image, FX, FY, 0, 0), image)

    def test_off_axis(self):
        for pan, tilt, zoom in ((-16, 28, 1), (16, -28, 1), (9, 12, 1.5)):
            matrix = projection(1664, 1984, 672, 672, pan, tilt, zoom)
            self.assertTrue(covered(matrix, 1664, 1984))
            p, t = map(math.radians, (pan, tilt))
            for u, v in ((0, 0), (639, 0), (639, 479), (0, 479), (319.5, 239.5)):
                a, b, d = matrix @ [u, v, 1]
                x, z = (a / d - 831.5) / 672, (991.5 - b / d) / 672
                right = x * math.cos(p) + math.sin(p)
                flat = math.cos(p) - x * math.sin(p)
                up = z * math.cos(t) - flat * math.sin(t)
                depth = flat * math.cos(t) + z * math.sin(t)
                self.assertAlmostEqual(
                    319.5 + 667.8915221105585 * zoom * right / depth, u
                )
                self.assertAlmostEqual(239.5 - 655.8308234967617 * zoom * up / depth, v)

    def test_uncovered(self):
        self.assertFalse(covered(projection(1664, 1984, 672, 672, 30, 28), 1664, 1984))
        image = np.full((480, 640), 255, np.uint8)
        self.assertFalse(reproject(image, FX, FY, 145, 0).any())

    def test_warp(self):
        image = np.zeros((801, 901), np.uint8)
        cv2.circle(image, (450, 400), 5, 255, -1)
        view = reproject(image, 500, 500, 10, 7, 1.5)
        y, x = np.nonzero(view > 127)
        self.assertAlmostEqual(
            x.mean(),
            319.5 + 1.5 * FX * math.tan(math.radians(10)) / math.cos(math.radians(7)),
            delta=0.25,
        )
        self.assertAlmostEqual(
            y.mean(), 239.5 + 1.5 * FY * math.tan(math.radians(7)), delta=0.25
        )


class Motors(unittest.TestCase):
    def setUp(self):
        self.cam = Camera()
        self.body = {"op": "follow", "session": self.cam.session}
        self.body["follow"] = self.cam.request(dict(self.body, action="begin"), 0)[
            "follow"
        ]

    def aim(self, now, **args):
        return self.cam.request(dict(self.body, action="aim", **args), now)

    def test_delay_tau_and_ages(self):
        self.aim(0, pan="10.000", tilt="-10.000")
        self.assertEqual(self.cam.advance(80), (0, 0))
        pan, tilt = self.cam.advance(110)
        self.assertEqual(pan, 0)
        self.assertAlmostEqual(tilt, -10 * (1 - math.exp(-30 / 222)))
        self.assertAlmostEqual(self.cam.advance(302)[1], -10 * (1 - math.exp(-1)))
        self.assertAlmostEqual(self.cam.advance(336)[0], 10 * (1 - math.exp(-1)))
        reading = self.aim(349)
        self.assertEqual(reading["pan_age_ms"], 34)
        self.assertEqual(reading["tilt_age_ms"], 34)
        self.assertAlmostEqual(reading["pan"], 10 * (1 - math.exp(-(315 - 110) / 226)))
        self.assertAlmostEqual(reading["tilt"], -10 * (1 - math.exp(-(315 - 80) / 222)))

    def test_cap_step_and_reversal(self):
        motor = Motor(110, 226, 145)
        motor.aim(0, 160)
        motor.aim(200, -100)
        self.assertEqual(motor.command, -100)
        self.assertEqual(motor.advance(310), 12)
        self.assertAlmostEqual(motor.advance(410), 6)
        motor = Motor(0, 226, 145)
        motor.aim(0, 73.56)
        self.assertAlmostEqual(motor.advance(1226), 73.56 - 13.56 / math.e)

    def test_end_and_expiry(self):
        self.aim(0, pan=200, tilt=-99)
        self.assertEqual((self.cam.pan.command, self.cam.tilt.command), (145, -55))
        self.assertFalse(self.aim(10, follow="other", pan=0, tilt=0)["ok"])
        self.assertFalse(self.aim(20, pan=0, tilt="nan")["ok"])
        self.assertFalse(self.aim(2000)["ok"])
        self.assertAlmostEqual(self.cam.advance(2500)[0], (2000 - 110) * 0.06)
        begin = dict(self.body, action="begin")
        lease = self.cam.request(begin, 2500)["follow"]
        self.assertFalse(self.cam.request(begin, 2501)["ok"])
        self.assertFalse(self.aim(2502, follow=lease, session="wrong")["ok"])
        self.assertTrue(self.aim(2503, follow=lease, pan=-95, tilt=42)["ok"])
        self.assertTrue(
            self.cam.request(dict(self.body, action="end", follow=lease), 2510)["ok"]
        )
        self.assertEqual(self.cam.advance(2510), self.cam.advance(3500))


class Desktop(unittest.TestCase):
    def test_clients(self):
        src = (HERE.parent.parent / "apps/desktop/src").resolve(strict=True)
        node = Path(
            subprocess.check_output(
                ["node", "-p", "process.execPath"], text=True
            ).strip()
        )
        with tempfile.TemporaryDirectory(dir=Path.home()) as folder:
            scene = Path(folder) / "scene.json"
            image = np.zeros((480, 640, 3), np.uint8)
            cv2.rectangle(image, (10, 10), (140, 140), (100, 200, 255), -1)
            self.assertTrue(cv2.imwrite(str(scene.with_name("test.png")), image))
            scene.write_text(
                json.dumps(
                    {
                        "width": 640,
                        "height": 480,
                        "fx": FX,
                        "fy": FY,
                        "fps": 25,
                        "frames": [{"file": "test.png"}] * 2,
                    }
                )
            )
            clip = Scene(scene)
            self.assertEqual(
                [clip.index(t) for t in (-1, 0, 39, 40, 80)],
                [(0, False), (0, False), (0, False), (1, False), (1, True)],
            )
            with subprocess.Popen(
                [
                    sys.executable,
                    "-B",
                    str(HERE / "sim.py"),
                    str(scene),
                    "--home-parent",
                    str(folder),
                    "--retain",
                    "--magnification",
                    "1.5",
                ],
                stdout=subprocess.PIPE,
                text=True,
            ) as server:
                try:
                    ready = json.loads(server.stdout.readline())
                    home = Path(ready["home"])
                    self.assertEqual(home.parent, Path(folder))
                    self.assertEqual(stat.S_IMODE(home.stat().st_mode), 0o700)
                    self.assertEqual(Path(ready["socket"]), home / SOCKET)
                    self.assertTrue((home / SOCKET).is_socket())
                    nonce = secrets.token_hex(16)
                    (home / "test-nonce").write_text(nonce)
                    result = subprocess.run(
                        [
                            node,
                            "--single-threaded",
                            HERE / "client.mjs",
                            src,
                            home,
                            nonce,
                        ],
                        cwd=home,
                        env={
                            "HOME": str(home),
                            "TMPDIR": str(home),
                            "UV_THREADPOOL_SIZE": "1",
                        },
                        check=True,
                        text=True,
                        stdout=subprocess.PIPE,
                        timeout=10,
                    )
                finally:
                    server.terminate()
                    server.wait(timeout=5)
                self.assertEqual(server.returncode, 0)
            truth = {
                row["seq"]: row
                for row in map(
                    json.loads, Path(ready["truth"]).read_text().splitlines()
                )
            }
            for record in json.loads(result.stdout):
                item = truth[record["seq"]]
                self.assertTrue(item["covered"])
                self.assertEqual(item["magnification"], 1.5)
                path = Path(item["jpeg"])
                self.assertEqual(path.stat().st_size, record["bytes"])
                self.assertEqual(cv2.imread(str(path)).shape, (480, 640, 3))
            events = list(
                map(json.loads, Path(ready["events"]).read_text().splitlines())
            )
            self.assertEqual(
                [e["action"] for e in events], ["status", "begin", "aim", "end", "aim"]
            )
            self.assertEqual([e["ok"] for e in events], [True] * 4 + [False])
            self.assertEqual(events[2]["target_pan"], 7.25)
            shutil.rmtree(home)


if __name__ == "__main__":
    os.umask(0o077)
    cv2.setNumThreads(1)
    cv2.ocl.setUseOpenCL(False)
    unittest.main()
