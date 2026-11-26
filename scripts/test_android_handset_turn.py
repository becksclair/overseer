import argparse
import datetime
import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path

from android_handset_turn import HandsetTurn, latest_final, wait


class HandsetTurnTest(unittest.TestCase):
    def feed(self, turn, first_ms, last_ms, rms):
        for sample_ms in range(first_ms, last_ms + 1, 20):
            turn.frame(sample_ms, rms)

    def test_pause_inside_greeting(self):
        turn = HandsetTurn(0, 0.01)
        self.feed(turn, 0, 200, 0.1)
        self.feed(turn, 220, 1800, 0)
        self.assertEqual(turn.state(1800, final_ms=None), "waiting")
        self.feed(turn, 1820, 2100, 0.1)
        self.feed(turn, 2120, 3280, 0)
        self.assertEqual(turn.state(3280, final_ms=2060), "waiting")
        self.feed(turn, 3300, 3440, 0)
        self.assertEqual(turn.state(3440, final_ms=2060), "finished")

    def test_late_greeting(self):
        turn = HandsetTurn(0, 0.01)
        self.feed(turn, 0, 19800, 0)
        self.assertEqual(turn.state(19800, final_ms=None), "waiting")
        self.feed(turn, 19820, 20400, 0.1)
        self.feed(turn, 20420, 21800, 0)
        self.assertEqual(turn.state(21800, final_ms=20100), "finished")

    def test_quiet_requires_recorded_frames_through_the_threshold(self):
        turn = HandsetTurn(0, 0.01)
        self.feed(turn, 0, 40, 0.1)
        self.feed(turn, 60, 1240, 0)
        self.assertEqual(turn.state(1360, final_ms=100), "waiting")
        self.feed(turn, 1260, 1360, 0)
        self.assertEqual(turn.state(1360, final_ms=100), "finished")

    def test_no_greeting(self):
        turn = HandsetTurn(0, 0.01)
        self.feed(turn, 0, 24200, 0)
        self.assertEqual(turn.state(24200, final_ms=None), "missing")

    def test_only_ledger(self):
        turn = HandsetTurn(0, 0.01)
        self.feed(turn, 0, 24200, 0)
        self.assertEqual(turn.state(24200, final_ms=4000), "inaudible")

    def test_gap_or_active_playback(self):
        turn = HandsetTurn(0, 0.01)
        self.feed(turn, 0, 200, 0.1)
        self.feed(turn, 220, 1600, 0)
        self.assertEqual(
            turn.state(1600, final_ms=300, playback_active=True), "waiting"
        )
        self.assertEqual(turn.state(2600, final_ms=300), "waiting")
        self.feed(turn, 2700, 3200, 0)
        self.assertEqual(turn.state(3200, final_ms=300), "waiting")


class RecordingTest(unittest.TestCase):
    def test_stalled_partial_frame_obeys_duration(self):
        with tempfile.TemporaryDirectory() as folder:
            ffmpeg = Path(folder) / "ffmpeg"
            ffmpeg.write_text(
                f"#!{sys.executable}\nimport os, time\nos.write(1, bytes(320))\ntime.sleep(5)\n"
            )
            ffmpeg.chmod(0o700)
            levels = Path(folder) / "levels.tsv"
            process = subprocess.run(
                [
                    sys.executable,
                    Path(__file__).with_name("android_handset_turn.py"),
                    "meter",
                    "--device",
                    ":0",
                    "--levels",
                    levels,
                    "--duration-seconds",
                    "0.15",
                ],
                env={**os.environ, "PATH": folder + os.pathsep + os.environ["PATH"]},
                capture_output=True,
                check=False,
                text=True,
                timeout=3,
            )
            self.assertNotEqual(process.returncode, 0)
            self.assertIn("Microphone stream stalled", process.stderr)
            self.assertEqual(levels.read_text(), "")


class SessionScopeTest(unittest.TestCase):
    def test_unscripted_user_turn_aborts_before_choosing_question(self):
        with tempfile.TemporaryDirectory() as folder:
            ledger = Path(folder) / "ledger.db"
            levels = Path(folder) / "room.tsv"
            levels.touch()
            with closing(sqlite3.connect(ledger)) as db, db:
                db.execute(
                    "CREATE TABLE session_events (session_id, event_type, sequence, created_at, envelope_json)"
                )
                db.execute(
                    "INSERT INTO session_events VALUES ('test', 'UserTurnFinal', 1, ?, ?)",
                    (
                        datetime.datetime.now(datetime.UTC).isoformat(),
                        json.dumps({"source": "openai"}),
                    ),
                )
            args = argparse.Namespace(
                ledger=ledger,
                levels=levels,
                session_id="test",
                since_ms=0,
                threshold_rms=0.01,
                quiet_ms=1300,
                timeout_seconds=1,
                challenge=True,
            )
            with redirect_stdout(io.StringIO()) as result:
                self.assertEqual(wait(args), 2)
            report = json.loads(result.getvalue())
            self.assertEqual(report["decision"], "unscripted-input")
            self.assertNotIn("question", report)

    def test_accepts_only_fresh_durable_final_on_target_session(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute(
                "CREATE TABLE session_events (session_id, event_type, sequence, created_at, envelope_json)"
            )
            for session, kind, sequence, stamp, source in [
                ("a", "AssistantTurnFinal", 1, 1200, "openai"),
                ("a", "UserTurnFinal", 2, 1400, "openai"),
                ("b", "AssistantTurnFinal", 3, 2200, "openai"),
                ("a", "AssistantTurnFinal", 4, 2400, "operator"),
            ]:
                utc = datetime.datetime.fromtimestamp(stamp / 1000, datetime.UTC)
                db.execute(
                    "INSERT INTO session_events VALUES(?,?,?,?,?)",
                    (
                        session,
                        kind,
                        sequence,
                        utc.isoformat(),
                        json.dumps({"source": source}),
                    ),
                )
            self.assertEqual(latest_final(db, "a", 1100), 1200)
            self.assertIsNone(latest_final(db, "a", 1300))
            self.assertIsNone(latest_final(db, "missing", 0))


if __name__ == "__main__":
    unittest.main()
