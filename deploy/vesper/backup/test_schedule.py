from datetime import datetime
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import schedule


class ScheduleTest(unittest.TestCase):
    def test_catch_up_after_sleep_and_login(self):
        yesterday = datetime(2026, 12, 21, 3, 18).timestamp()
        self.assertFalse(schedule.due(datetime(2026, 12, 22, 3, 14), 15, yesterday))
        self.assertTrue(schedule.due(datetime(2026, 12, 22, 3, 15), 15, yesterday))
        self.assertTrue(schedule.due(datetime(2026, 12, 22, 12), 15, yesterday))
        self.assertTrue(schedule.due(datetime(2026, 12, 23, 1), 30, yesterday))

    def test_failure_is_visible_then_retried_only_until_success(self):
        with tempfile.TemporaryDirectory() as d, patch.object(schedule, "MAC", Path(d)):
            status = schedule.MAC / "status"
            with patch.dict(os.environ, HOME=d), self.assertRaises(subprocess.CalledProcessError):
                schedule.backup("svartal", status)
            self.assertEqual(status.read_text(), "failed 0\n")
            with patch("subprocess.check_output", return_value="ok 1000"), \
                    patch("time.time", return_value=2000), patch("subprocess.run") as run:
                schedule.monitor()
                self.assertEqual(run.call_count, 2)
                self.assertIn("Svartal failed", run.call_args.args[0][-1])
                schedule.monitor()
                self.assertEqual(run.call_count, 2)
            with patch("subprocess.run") as run:
                schedule.backup("svartal", status)
                schedule.backup("svartal", status)
                run.assert_called_once()
            self.assertTrue(status.read_text().startswith("ok "))

    def test_wake_rechecks_before_alerting(self):
        with tempfile.TemporaryDirectory() as d, patch.object(schedule, "MAC", Path(d)):
            with patch.object(schedule, "issues_now", side_effect=[[("Svartal", "overdue")], []]), \
                    patch("time.sleep") as wait, patch("subprocess.run") as run:
                schedule.monitor()
                wait.assert_called_once_with(120)
                run.assert_not_called()

    def test_stopped_or_unreachable_job(self):
        self.assertIsNotNone(schedule.problem("", 1))
        self.assertIsNotNone(schedule.problem("ok 1", 28 * 3600))
        self.assertIsNone(schedule.problem("ok 1", 25 * 3600))


if __name__ == "__main__":
    unittest.main()
