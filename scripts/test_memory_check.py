"""Offline fixtures for the aggregate memory check."""

import json
import sqlite3
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import memory_check as check

WINDOW = ("2027-01-01", "2027-01-03")


class MemoryCheck(unittest.TestCase):
    def test_reads_and_delivery_across_rotated_files(self):
        with TemporaryDirectory() as root:
            directory = Path(root)
            self.assertEqual(
                check.diagnostics(directory, WINDOW), "diagnostics unavailable"
            )

            def write(part, *rows):
                with (directory / f"diagnostics-{part}.jsonl").open("w") as stream:
                    for row in rows:
                        print(
                            json.dumps({"at": f"2027-01-0{part}", "run": 1, **row}),
                            file=stream,
                        )

            read = {
                "type": "memory.read",
                "kind": "startup",
                "cache": False,
                "status": "found",
                "count": 2,
                "durationMs": 300,
            }
            write(
                1,
                dict(read, request="first"),
                dict(read, request="chat", kind="explorer", channel="chat"),
                dict(read, request="event", kind="explorer", channel="event"),
                dict(
                    read,
                    request="miss",
                    kind="explorer",
                    channel="chat",
                    count=0,
                    status="empty",
                ),
                dict(read, request="second", cache=True),
                {"type": "explorers.context", "t": 200},
            )
            write(
                2,
                {"type": "memory.delivered", "request": "second", "delayMs": 490},
                {
                    "type": "memory.delivered",
                    "request": "chat",
                    "via": "initial",
                    "delayMs": 355,
                },
                {
                    "type": "explorers.read",
                    "t": 300,
                    "tool": "memory_recall",
                    "ms": 212,
                },
            )
            result = check.diagnostics(directory, WINDOW)
            self.assertEqual(
                result["memory"]["explorer"]["byChannel"],
                {"chat": {"initial": 1, "empty": 1}, "event": {"undelivered": 1}},
            )
            self.assertEqual(result["firstRecord"], WINDOW[0])
            self.assertEqual(result["lastRecord"], "2027-01-02")
            self.assertEqual(result["explorers"]["finishedAfterContext"], 1)
            reads = result["memory"]["startup"]
            self.assertEqual(
                (reads["requests"], reads["cached"], reads["delivered"]), (2, 1, 1)
            )
            self.assertEqual(reads["firstDeliveryMs"]["median"], 490)

    def test_counts_results_without_exporting_text_or_writing(self):
        with TemporaryDirectory() as root:
            file = Path(root) / "fixture.sqlite"
            db = sqlite3.connect(file)
            for table in ("brain_transcript_entries", "brain_subagent_entries"):
                db.execute(f"CREATE TABLE {table}(kind,payload,committed_at)")
            for tool, data in [
                ("memory_recall", {"results": [{"text": "private"}] * 2}),
                ("find_procedures", {"procedures": [{"name": "example"}]}),
                ("read_procedure", {"procedure": "private"}),
                ("save_procedure", {"status": "updated"}),
            ]:
                text = f'<untrusted_data_xyz source="test">{json.dumps(data)}</untrusted_data_xyz>'
                value = {
                    "message": {
                        "role": "toolResult",
                        "toolName": tool,
                        "content": [{"text": text}],
                    }
                }
                db.execute(
                    "INSERT INTO brain_transcript_entries VALUES ('message',?,?)",
                    (json.dumps(value), WINDOW[0]),
                )
            db.commit()
            db.close()
            with check.database(file) as db:
                with self.assertRaises(sqlite3.OperationalError):
                    db.execute("DELETE FROM brain_transcript_entries")
                direct, skills, _ = check.tools(db, WINDOW)
            self.assertNotIn("private", json.dumps([direct, skills]))
            self.assertEqual(direct["repeatSlots"], 1)
            self.assertEqual(
                (skills["listed"], skills["opened"], skills["updated"]), (1, 1, 1)
            )

    def test_nightly_tool_results_and_pruned_transcripts(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript("""
        CREATE TABLE routine_executions(run_id,executor,state,due_at);
        CREATE TABLE routine_transcript_entries(run_id,kind,payload,committed_at);
        INSERT INTO routine_executions VALUES (1,'learning','completed',unixepoch('2027-01-01')*1000),
                                            (2,'learning','completed',unixepoch('2027-01-02')*1000);
        """)
        db.execute(
            "INSERT INTO routine_executions VALUES (3,'learning','completed',unixepoch('2027-01-02')*1000)"
        )
        db.execute(
            "INSERT INTO routine_transcript_entries VALUES (3,'event',?,'2027-01-02')",
            (json.dumps({"review": {"reason": "reviewed", "updated": 2}}),),
        )
        for tool, status in [
            ("save_procedure", "saved"),
            ("change_procedure", "forgotten"),
        ]:
            payload = {
                "message": {
                    "role": "toolResult",
                    "toolName": tool,
                    "content": [{"text": json.dumps({"status": status})}],
                }
            }
            db.execute(
                "INSERT INTO routine_transcript_entries VALUES (2,'message',?,'2027-01-02')",
                (json.dumps(payload),),
            )
        result = check.nightly(db, WINDOW)
        self.assertEqual(result["runs"]["completed"], 3)
        self.assertEqual(result["retainedTranscripts"], 2)
        self.assertEqual(result["changes"]["updated"], 2)
        self.assertEqual(result["changes"]["saved"], 1)
        self.assertEqual(result["changes"]["forgotten"], 1)

    @patch("memory_check.subprocess.run")
    def test_multiple_units_do_not_duplicate_writes(self, run):
        run.return_value.stdout = "a|doc|12|23\na|doc|12|\n"
        receipts = {"a": ("doc", "brain")}
        result = check.hindsight(receipts, WINDOW)
        self.assertIn("BEGIN READ ONLY", run.call_args.kwargs["input"])
        self.assertEqual(
            (result["matched"], result["rawUnits"], result["consolidated"]), (1, 2, 1)
        )
        self.assertEqual(result["saidToStoredMs"]["brain"]["n"], 1)
        run.side_effect = OSError()
        self.assertIn("unavailable", check.hindsight(receipts, WINDOW))
