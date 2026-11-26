import argparse
import datetime
import io
import json
import sqlite3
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


class SessionScopeTest(unittest.TestCase):
    def test_unscripted_user_turn_aborts_before_choosing_question(self):
        with tempfile.TemporaryDirectory() as folder:
            ledger = Path(folder) / "ledger.db"
            levels = Path(folder) / "room.tsv"
            levels.touch()
            with closing(sqlite3.connect(ledger)) as db, db:
                db.execute(
                    "CREATE TABLE session_events (session_id, event_type, sequence, created_at)"
                )
                db.execute(
                    "INSERT INTO session_events VALUES ('test', 'UserTurnFinal', 1, ?)",
                    (datetime.datetime.now(datetime.UTC).isoformat(),),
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
                "CREATE TABLE session_events (session_id, event_type, sequence, created_at)"
            )
            for session, kind, sequence, stamp in [
                ("a", "AssistantTurnFinal", 1, 1200),
                ("a", "UserTurnFinal", 2, 1400),
                ("b", "AssistantTurnFinal", 3, 2200),
            ]:
                utc = datetime.datetime.fromtimestamp(stamp / 1000, datetime.UTC)
                db.execute(
                    "INSERT INTO session_events VALUES(?,?,?,?)",
                    (session, kind, sequence, utc.isoformat()),
                )
            self.assertEqual(latest_final(db, "a", 1100), 1200)
            self.assertIsNone(latest_final(db, "a", 1300))
            self.assertIsNone(latest_final(db, "missing", 0))


if __name__ == "__main__":
    unittest.main()
