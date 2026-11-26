"""Record handset speaker levels and wait for a completed audible assistant turn.

Start "meter" before a call. Pass its output, the target session's local ledger
and the host wall-clock timestamp at the start of the expected turn to "wait".
The gate returns 0 only after physical speech, a durable assistant final and
sustained silence. Missing evidence never authorizes the next caller prompt.
"""

import argparse
import array
import datetime
import json
import math
import os
import select
import sqlite3
import subprocess
import time
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

from android_handset_challenge import choose, measure


@dataclass
class HandsetTurn:
    start_ms: float
    threshold: float
    quiet_ms: float = 1300
    missing_after_ms: float = 24000
    onset_ms: float | None = None
    last_voice_ms: float | None = None
    quiet_since_ms: float | None = None
    previous_ms: float | None = None
    voiced_since_ms: float | None = None

    def frame(self, at_ms: float, rms: float) -> None:
        if at_ms < self.start_ms or (
            self.previous_ms is not None and at_ms <= self.previous_ms
        ):
            return
        if self.previous_ms is None or at_ms - self.previous_ms > 220:
            self.quiet_since_ms = None
            self.voiced_since_ms = None
        self.previous_ms = at_ms
        if rms >= self.threshold:
            if self.voiced_since_ms is None:
                self.voiced_since_ms = at_ms
            if at_ms - self.voiced_since_ms >= 40 and self.onset_ms is None:
                self.onset_ms = self.voiced_since_ms
            self.last_voice_ms = at_ms
            self.quiet_since_ms = None
        else:
            self.voiced_since_ms = None
            if self.quiet_since_ms is None:
                self.quiet_since_ms = at_ms

    def state(
        self, now_ms: float, *, final_ms: float | None, playback_active: bool = False
    ) -> str:
        if (
            self.previous_ms is None
            or now_ms - self.previous_ms > 220
            or playback_active
        ):
            return "waiting"
        if (
            self.quiet_since_ms is None
            or self.previous_ms - self.quiet_since_ms < self.quiet_ms
        ):
            return "waiting"
        if (
            self.onset_ms is not None
            and final_ms is not None
            and self.start_ms <= final_ms <= now_ms
        ):
            return "finished"
        if self.onset_ms is None and now_ms - self.start_ms >= self.missing_after_ms:
            return "inaudible" if final_ms is not None else "missing"
        return "waiting"


def record(device: str, levels: Path, duration: float) -> None:
    command = [
        "ffmpeg",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "avfoundation",
        "-i",
        device,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "-flush_packets",
        "1",
        "pipe:1",
    ]
    deadline = time.monotonic() + duration
    with (
        levels.open("x", buffering=1) as output,
        subprocess.Popen(command, stdout=subprocess.PIPE) as microphone,
    ):
        fd = microphone.stdout.fileno()
        frame = bytearray()
        last_frame = None
        try:
            while (remaining := deadline - time.monotonic()) > 0:
                readable, _, _ = select.select([fd], [], [], remaining)
                if not readable:
                    break
                chunk = os.read(fd, 640 - len(frame))
                if not chunk:
                    raise RuntimeError(
                        "Microphone stream ended before recording completed"
                    )
                frame.extend(chunk)
                if len(frame) < 640:
                    continue
                samples = array.array("h", frame)
                rms = math.sqrt(sum(x * x for x in samples) / len(samples)) / 32768
                output.write(f"{time.time_ns() / 1e6:.2f}\t{rms:.8f}\n")
                last_frame = time.monotonic()
                frame.clear()
            if last_frame is None or deadline - last_frame > 0.22:
                raise RuntimeError(
                    "Microphone stream stalled before recording completed"
                )
        finally:
            microphone.terminate()
            try:
                microphone.wait(timeout=1)
            except subprocess.TimeoutExpired:
                microphone.kill()


def latest_final(
    db: sqlite3.Connection,
    session: str,
    since_ms: float,
    kind: str = "AssistantTurnFinal",
) -> float | None:
    row = db.execute(
        """SELECT created_at FROM session_events
           WHERE session_id = ? AND event_type = ?
             AND json_extract(envelope_json, '$.source') = 'openai'
           ORDER BY sequence DESC LIMIT 1""",
        (session, kind),
    ).fetchone()
    if row is None:
        return None
    stamp = datetime.datetime.fromisoformat(row[0]).timestamp() * 1000
    return stamp if stamp >= since_ms else None


def wait(args: argparse.Namespace) -> int:
    turn = HandsetTurn(args.since_ms, args.threshold_rms, quiet_ms=args.quiet_ms)
    deadline = time.monotonic() + args.timeout_seconds
    decision = "waiting"
    with (
        args.levels.open() as levels,
        closing(
            sqlite3.connect(args.ledger.resolve().as_uri() + "?mode=ro", uri=True)
        ) as db,
    ):
        while decision == "waiting":
            while True:
                position = levels.tell()
                line = levels.readline()
                if not line.endswith("\n"):
                    levels.seek(position)
                    break
                stamp, rms = line.split()
                turn.frame(float(stamp), float(rms))
            final = latest_final(db, args.session_id, args.since_ms)
            now = time.time_ns() / 1e6
            decision = turn.state(now, final_ms=final)
            if (
                args.challenge
                and latest_final(db, args.session_id, args.since_ms, "UserTurnFinal")
                is not None
            ):
                decision = "unscripted-input"
            if decision == "waiting" and time.monotonic() >= deadline:
                decision = "timeout"
            if decision == "waiting":
                time.sleep(0.04)
        challenge = {}
        if decision == "finished" and args.challenge:
            entries = db.execute(
                """SELECT coalesce(json_extract(envelope_json, '$.payload.text'),
                                   json_extract(envelope_json, '$.payload.summary'))
                   FROM session_events WHERE session_id = ?""",
                (args.session_id,),
            )
            history = " ".join(text for (text,) in entries if isinstance(text, str))
            question, answer = choose(
                history, {word.lower() for word in args.used_answer}
            )
            challenge = {"question": question, "expectedAnswer": answer}
    print(
        json.dumps(
            {
                **challenge,
                "decision": decision,
                "turnStartMs": args.since_ms,
                "firstAudibleMs": turn.onset_ms,
                "assistantFinalMs": final,
                "lastVoicedMs": turn.last_voice_ms,
                "decisionMs": now,
                "continuousQuietMs": turn.previous_ms - turn.quiet_since_ms
                if turn.quiet_since_ms is not None
                else None,
            }
        )
    )
    return 0 if decision == "finished" else 2


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    meter = commands.add_parser(
        "meter", help="record Mac microphone RMS at 20 ms intervals"
    )
    meter.add_argument(
        "--device", required=True, help="AVFoundation audio input, e.g. :0"
    )
    meter.add_argument("--levels", type=Path, required=True, help="new TSV file")
    meter.add_argument("--duration-seconds", type=float, required=True)
    gate = commands.add_parser(
        "wait", help="gate the next caller prompt on completed physical playout"
    )
    gate.add_argument("--levels", type=Path, required=True)
    gate.add_argument("--ledger", type=Path, required=True)
    gate.add_argument("--session-id", required=True)
    gate.add_argument(
        "--since-ms", type=float, required=True, help="host wall clock in milliseconds"
    )
    gate.add_argument(
        "--threshold-rms",
        type=float,
        required=True,
        help="calibrate above this room's ambient noise",
    )
    gate.add_argument("--quiet-ms", type=float, default=1300)
    gate.add_argument("--timeout-seconds", type=float, default=45)
    gate.add_argument(
        "--challenge",
        action="store_true",
        help="choose a fresh question after the greeting",
    )
    gate.add_argument(
        "--used-answer",
        action="append",
        default=[],
        help="exclude a previous local fixture answer",
    )
    score = commands.add_parser(
        "score", help="score word-aligned audio recorded from the tap through the reply"
    )
    score.add_argument(
        "--words",
        type=Path,
        required=True,
        help="full-call JSON array with word, startMs, endMs on the host clock",
    )
    score.add_argument("--answer", required=True)
    score.add_argument("--cue-start-ms", required=True, type=float)
    score.add_argument("--cue-end-ms", required=True, type=float)
    args = parser.parse_args()
    if args.command == "score":
        verdict = measure(
            json.loads(args.words.read_text()),
            args.answer,
            args.cue_start_ms,
            args.cue_end_ms,
        )
        print(json.dumps(verdict))
        return 0 if verdict["valid"] else 2
    if args.command == "meter":
        record(args.device, args.levels, args.duration_seconds)
        return 0
    return wait(args)


if __name__ == "__main__":
    raise SystemExit(main())
