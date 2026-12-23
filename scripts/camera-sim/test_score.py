"""Small synthetic fixtures for joining the rendered, streamed and displayed views."""

import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np
from score import inside, locate, project, score
from sim import FX, FY, Scene


class Scoring(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.actor = {"head_xyz": [0, 1, 0], "face_xyz": [0, 1, 0]}
        self.render = self.root / "still.png"
        self.assertTrue(
            cv2.imwrite(str(self.render), np.zeros((480, 640, 3), np.uint8))
        )
        self.scene = self.root / "scene.json"
        self.scene.write_text(
            json.dumps(
                {
                    "frames": [
                        {
                            "frame_index": 0,
                            "file": "still.png",
                            "actors": {"ADMIN": self.actor},
                        }
                    ],
                    "take": "test",
                    "fps": 30,
                    "width": 640,
                    "height": 480,
                    "fx": FX,
                    "fy": FY,
                    "images": {
                        "still.png": hashlib.sha256(
                            self.render.read_bytes()
                        ).hexdigest()
                    },
                    "camera_xyz": [0, 0, 0],
                }
            )
        )
        self.mark = {
            "visible": True,
            "dim": False,
            "x": 0.5,
            "y": 0.5,
            "side": 80,
            "at": 100,
            "seq": 3,
        }
        self.preview = self.root / "preview.json"
        self.preview.write_text(
            json.dumps(
                {
                    "key": hashlib.sha256(self.scene.read_bytes()).hexdigest(),
                    "drawn": [
                        self.mark,
                        dict(self.mark, at=116),
                        dict(self.mark, seq=4, at=133),
                    ],
                }
            )
        )
        self.frame = {
            "seq": 3,
            "captured_at_ms": 90,
            "elapsed_ms": 0,
            "frame_index": 0,
            "pan": 0,
            "tilt": 0,
            "magnification": 1,
            "covered": True,
            "age_ms": 2,
            "ended": False,
        }
        self.exposures = self.root / "exposures.jsonl"
        self.exposures.write_text(
            json.dumps(self.frame)
            + "\n"
            + json.dumps(dict(self.frame, seq=4, elapsed_ms=34, ended=True))
            + "\n"
        )
        (self.root / "motors.jsonl").write_text("")

    def test_presentation_is_not_a_new_exposure(self):
        result = score(self.root)
        self.assertEqual(result["exposures"], 1)
        self.assertEqual(result["preview_exposures"], 1)
        self.assertEqual(result["mark_presentations"]["on_owner"], 2)
        self.assertEqual(result["display_age_ms"]["maximum"], 26)
        self.assertEqual(result["head_error_deg"]["median"], 0)

    def test_missed_sensor_and_preview_are_distinct(self):
        self.exposures.write_text(
            json.dumps(dict(self.frame, tilt=17))
            + "\n"
            + json.dumps(dict(self.frame, seq=4, elapsed_ms=34, ended=True))
            + "\n"
        )
        result = score(self.root)
        self.assertAlmostEqual(
            result["face_time_ms"]["follow_outside_preview"], 1000 / 30
        )
        self.assertEqual(result["face_time_ms"]["follow_outside_sensor"], 0)
        self.assertEqual(result["face_time_ms"]["fixed_outside_preview"], 0)
        self.exposures.write_text(
            json.dumps(dict(self.frame, tilt=25))
            + "\n"
            + json.dumps(dict(self.frame, seq=4, elapsed_ms=34, ended=True))
            + "\n"
        )
        result = score(self.root)
        self.assertEqual(result["mark_presentations"]["solid_owner_outside_sensor"], 2)
        self.assertAlmostEqual(
            result["face_time_ms"]["follow_outside_sensor"], 1000 / 30
        )

    def test_ambiguity_and_crop(self):
        self.assertEqual(
            locate(self.mark, {"ADMIN": (300, 220), "OTHER": (310, 220)}), "ambiguous"
        )
        self.assertEqual(
            locate(self.mark, {"ADMIN": (0, 200), "OTHER": (320, 220)}), "on_guest"
        )
        self.assertEqual(
            locate(dict(self.mark, y=0.1), {"ADMIN": (320, 48)}), "off_target"
        )
        self.assertTrue(inside((320, 48)))
        self.assertFalse(inside((320, 48), 60))
        self.assertIsNone(project((0, -1, 0), 0, 0, 1)[1])

    def test_mismatched_or_partial_runs(self):
        complete = self.exposures.read_text()
        self.exposures.write_text(json.dumps(self.frame))
        with self.assertRaisesRegex(ValueError, "before take finished"):
            score(self.root)
        self.exposures.write_text(complete)
        self.scene.write_text(self.scene.read_text() + " ")
        with self.assertRaisesRegex(ValueError, "does not belong"):
            score(self.root)

    def test_turned_source_covers_its_own_heading(self):
        data = json.loads(self.scene.read_text())
        data["source_pan_deg"] = 20.2
        self.scene.write_text(json.dumps(data))
        scene = Scene(self.scene)
        self.assertTrue(scene.render(0, 20.2, 0, 1, None, 1)[1])
        self.assertFalse(scene.render(0, 0, 0, 1, None, 2)[1])

    def test_stamped_jpeg_and_stale_take(self):
        scene = Scene(self.scene, preload=True, stamp=True)
        jpeg, ok = scene.render(0, 0, 0, 1, None, 0x0AFF02)
        self.assertTrue(ok)
        frame = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE)
        self.assertEqual(
            np.packbits(frame[4, 4:256:8] > 127).tolist(), [10, 255, 2, 11]
        )
        self.render.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "Stale scene image"):
            Scene(self.scene, preload=True)


if __name__ == "__main__":
    unittest.main()
