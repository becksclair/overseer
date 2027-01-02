"""Aggregate evidence for the memory and skills review. Writes only JSON to stdout."""

import argparse
import hashlib
import json
import math
import re
import sqlite3
import statistics
import subprocess
from collections import Counter, defaultdict
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path


def database(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    db.execute("PRAGMA busy_timeout=2000")
    return closing(db)


def digest(value):
    # hindsightRequestId and hindsightDigest use JSON.stringify.
    return hashlib.sha256(
        json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def latency(samples):
    if not samples:
        return None
    return {
        "n": len(samples),
        "median": statistics.median(samples),
        "p95": sorted(samples)[math.ceil(len(samples) * 0.95) - 1],
    }


def captures(db, window, exclude):
    receipts = {
        key: (doc, state, content, session)
        for key, doc, state, content, session in db.execute(
            "SELECT request_id,document_id,status,content_digest,session_id FROM hindsight_retain_receipts WHERE origin='capture'"
        )
    }
    docs = {}
    counts = defaultdict(Counter)

    def match(key, lane):
        row = receipts.get(key)
        if not row:
            return False
        doc, state, _, _ = row
        docs[key] = (doc, lane)
        return state == "completed"

    for session, generation, seq, lane, role in db.execute(
        """
        SELECT voice_session_id, thread_generation, sequence, lane, capture_role
        FROM brain_transcript_entries JOIN operator_thread_bindings USING(voice_session_id,thread_generation)
        JOIN session_persona_snapshots ON session_id=voice_session_id
        WHERE capture_role IS NOT NULL AND capture_text IS NOT NULL AND driver='brain' AND persona_id IN ('sky','base','marta','renata')
        AND committed_at >= ? AND committed_at < ? AND NOT (committed_at>=? AND committed_at<?)""",
        (*window, *exclude),
    ):
        key = digest(["capture", session, generation, str(seq)])
        counts[lane]["eligible"] += 1
        counts[lane][role] += 1
        counts[lane]["saved"] += match(key, "brain")

    tables = {
        r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    imported = (
        dict(db.execute("SELECT event_id,request_id FROM hindsight_import_turns"))
        if "hindsight_import_turns" in tables
        else {}
    )
    speech = {}
    if "hindsight_speech_turns" in tables:
        for session, key, seq in db.execute("""
                SELECT session_id, request_id, value FROM hindsight_speech_turns
                JOIN hindsight_retain_receipts USING(request_id),json_each(sequences)"""):
            speech[session, seq] = key

    # Legacy stretches have no sequence list. Match their exact joined words to the
    # local digest, within a single leg, without exporting any text.
    known = set(imported.values()) | set(speech.values()) | docs.keys()
    legacy = {
        (session, content): key
        for key, (_, _, content, session) in receipts.items()
        if key not in known
    }
    calls = defaultdict(list)
    legs = defaultdict(list)
    voice = counts["ownerSpeech"]
    for session, seq, event, leg, call, words in db.execute(
        """
        SELECT e.session_id, e.sequence, e.event_id, u.provider_session_id,
               coalesce(u.logical_call_id,u.provider_session_id),e.envelope_json->>'$.payload.text'
        FROM session_events e JOIN voice_call_usage u ON u.voice_session_id=e.session_id
          AND instr(e.event_id,'voice:'||u.provider_session_id||':user:')=1
        JOIN session_persona_snapshots s ON s.session_id=e.session_id
        WHERE e.event_type='UserTurnFinal' AND e.envelope_json->>'$.source'='openai'
          AND e.envelope_json->>'$.ingestionPolicy'='eligible' AND e.envelope_json->>'$.taskId' IS NULL
          AND s.persona_id IN ('sky','base','marta','renata')
          AND e.created_at>=? AND e.created_at<? AND NOT (e.created_at>=? AND e.created_at<?)
          AND NOT EXISTS (SELECT 1 FROM hindsight_call_limits l LEFT JOIN voice_call_usage v
            ON v.voice_session_id=l.session_id AND v.provider_session_id=l.provider_session_id
            WHERE l.session_id=e.session_id AND l.cause='reset' AND l.after_sequence<e.sequence
            AND coalesce(v.logical_call_id,l.provider_session_id)=coalesce(u.logical_call_id,u.provider_session_id))
        ORDER BY e.session_id,e.sequence""",
        (*window, *exclude),
    ):
        legs[session, leg].append((seq, event, call, words))

    for (session, _leg), turns in legs.items():
        i = 0
        while i < len(turns):
            seq, event, call, words = turns[i]
            key = imported.get(event) or speech.get((session, seq))
            lane = "import" if event in imported else "speech"
            end = i + 1
            if not key:
                joined = words
                while True:
                    key = legacy.get((session, digest(joined)))
                    # Match the writer's STRETCH_BYTES (the first turn always fits).
                    if key or end == len(turns) or len(joined.encode()) >= 1500:
                        break
                    joined += "\n" + turns[end][3]
                    end += 1
                if not key:
                    end = i + 1
            saved = match(key, lane)
            if saved:
                voice[lane] += end - i
            calls[session, call].extend([saved] * (end - i))
            i = end
    voice.update(
        eligible=sum(map(len, calls.values())),
        saved=sum(sum(v) for v in calls.values()),
        calls=len(calls),
        fullySavedCalls=sum(map(all, calls.values())),
    )
    voice["unmatched"] = voice["eligible"] - voice["saved"]
    return counts, docs


def decoded(text):
    # Brain stores tool data inside a nonce-tagged untrusted_data element.
    if not text:
        return {}
    if text.startswith("<untrusted_data_"):
        text = text.partition(">")[2].rpartition("</")[0]
    try:
        result = json.loads(text)
        if isinstance(result, dict):
            return result
    except ValueError:
        pass
    return {}


def count_procedure(counts, name, data):
    counts[name] += 1
    if name == "find_procedures":
        counts["listed"] += len(data.get("procedures", []))
    if name == "read_procedure" and data.get("procedure"):
        counts["opened"] += 1
    status = data.get("status")
    if status in ("saved", "updated", "forgotten", "back", "correction-recorded"):
        counts[status] += 1


def tools(db, window, exclude):
    reads = Counter(requests=0, returned=0, errors=0, empty=0)
    skills = Counter(
        find_procedures=0,
        listed=0,
        read_procedure=0,
        opened=0,
        saved=0,
        updated=0,
        forgotten=0,
    )
    seen, timings = set(), []
    errors = Counter()
    for table in ("brain_transcript_entries", "brain_subagent_entries"):
        rows = db.execute(
            f"""
            SELECT payload->>'$.message.toolName', payload->>'$.message.isError',
              payload->>'$.message.durationMs', CASE WHEN payload->>'$.message.toolName' IN
              ('memory_recall','find_procedures','read_procedure','save_procedure',
               'change_procedure','mark_owner_correction') THEN payload->>'$.message.content[0].text' END
            FROM {table} WHERE kind='message' AND payload->>'$.message.role'='toolResult'
              AND committed_at>=? AND committed_at<? AND NOT (committed_at>=? AND committed_at<?)""",
            (*window, *exclude),
        )
        for name, error, ms, text in rows:
            if error:
                errors[name] += 1
            if not text:
                continue
            data = decoded(text)
            if name == "memory_recall":
                reads["requests"] += 1
                reads["worker"] += table == "brain_subagent_entries"
                reads["errors"] += bool(error)
                if ms is not None:
                    timings.append(ms)
                hits = data.get("results")
                if isinstance(hits, list):
                    reads["empty"] += not hits
                    reads["truncated"] += bool(data.get("truncated"))
                    reads["returned"] += len(hits)
                    seen.update(digest(hit["text"]) for hit in hits if "text" in hit)
                elif not error:
                    reads["unknownResult"] += 1
            else:
                count_procedure(skills, name, data)
    reads["admissions"] = db.execute(
        """SELECT count(*) FROM brain_transcript_entries
        WHERE kind='admission' AND committed_at>=? AND committed_at<? AND NOT (committed_at>=? AND committed_at<?)""",
        (*window, *exclude),
    ).fetchone()[0]
    return (
        dict(
            reads,
            latencyMs=latency(timings),
            distinctTexts=len(seen),
            repeatSlots=reads["returned"] - len(seen),
        ),
        skills,
        sum(n - 1 for n in errors.values()),
    )


def diagnostics(directory, window, exclude):
    calls, delivered = {}, {}
    sweeps = defaultdict(list)
    counts, times = Counter(), []
    first = last = None
    files = sorted(directory.glob("diagnostics-*.jsonl"))
    if not files:
        return "diagnostics unavailable"
    for path in files:
        with path.open() as stream:
            for line in stream:
                if not line.startswith("{"):
                    continue
                # Read only timestamp metadata for unrelated diagnostics.
                stamp = re.search(r'"at":\s*"([^"]+)"', line)
                if stamp and window[0] <= stamp[1] < window[1]:
                    first = min(first or stamp[1], stamp[1])
                    last = max(last or stamp[1], stamp[1])
                if '"memory.' not in line and '"explorers.' not in line:
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    counts["unreadableLines"] += 1
                    continue
                at = row.get("at", "")
                if not window[0] <= at < window[1] or exclude[0] <= at < exclude[1]:
                    continue
                event = row.get("type")
                if event == "memory.read":
                    calls[row["request"]] = row
                elif event == "memory.delivered":
                    delivered[row["request"]] = row["delayMs"]
                elif event in (
                    "explorers.planned",
                    "explorers.context",
                    "explorers.read",
                    "explorers.update",
                ):
                    sweeps[row["run"], row.get("session")].append(row)
    for events in sweeps.values():
        context = None
        for row in events:
            if row["type"] == "explorers.planned":
                context = None
            if row["type"] == "explorers.context" and context is None:
                context = row["t"]
            if row["type"] == "explorers.update":
                counts["updatesAllSources"] += 1
            if row["type"] != "explorers.read":
                continue
            name = row["tool"]
            if name in ("find_procedures", "read_procedure", "memory_recall"):
                counts[name] += 1
            if name == "memory_recall":
                times.append(row["ms"])
                if context is not None and row["t"] > context:
                    counts["finishedAfterContext"] += 1
    by_kind = {}
    for kind in sorted({row["kind"] for row in calls.values()}):
        group = [r for r in calls.values() if r["kind"] == kind]
        delays = [delivered[r["request"]] for r in group if r["request"] in delivered]
        by_kind[kind] = {
            "firstRead": min(r["at"] for r in group),
            "lastRead": max(r["at"] for r in group),
            "requests": len(group),
            "cached": sum(r["cache"] for r in group),
            "status": Counter(r["status"] for r in group),
            "results": sum(r["count"] for r in group),
            "latencyMs": latency([r["durationMs"] for r in group]),
            "delivered": len(delays),
            "withoutDelivery": len(group) - len(delays),
            "firstDeliveryMs": latency(delays),
        }
    return {
        "firstRecord": first,
        "lastRecord": last,
        "explorers": dict(counts, latencyMs=latency(times)),
        "memory": by_kind or "not recorded yet",
    }


def nightly(db, window):
    rows = db.execute(
        """SELECT e.state, t.payload->>'$.review.reason',t.payload->>'$.review.saved',
        t.payload->>'$.review.updated',t.payload->>'$.review.unchanged'
        FROM routine_executions e LEFT JOIN routine_transcript_entries t ON t.run_id=e.run_id
        AND t.kind='event' AND t.payload->'$.review' IS NOT NULL
        WHERE e.executor='learning' AND e.due_at >= unixepoch(?) * 1000 AND e.due_at < unixepoch(?) * 1000""",
        window,
    )
    state, reasons, results = Counter(), Counter(), Counter()
    for status, reason, *changes in rows:
        state[status] += 1
        reasons[reason or "no receipt"] += 1
        results.update(
            {k: v or 0 for k, v in zip(("saved", "updated", "unchanged"), changes)}
        )
    # The scheduler keeps run outcomes longer than the corresponding transcripts.
    tools = Counter()
    retained = set()
    for run, name, text in db.execute(
        """
        SELECT e.run_id, t.payload->>'$.message.toolName',
          CASE WHEN t.kind='message' AND t.payload->>'$.message.role'='toolResult'
            AND t.payload->>'$.message.toolName' IN ('save_procedure','change_procedure')
            THEN t.payload->>'$.message.content[0].text' END
        FROM routine_executions e JOIN routine_transcript_entries t USING(run_id)
        WHERE e.executor='learning' AND e.due_at >= unixepoch(?) * 1000 AND e.due_at < unixepoch(?) * 1000
          AND t.committed_at < ?
        """,
        (*window, window[1]),
    ):
        retained.add(run)
        if text:
            count_procedure(tools, name, decoded(text))
    return {
        "runs": state,
        "retainedTranscripts": len(retained),
        "receipts": reasons,
        "changes": results,
        "toolResults": tools,
    }


def is_learned(path):
    # Both writers mark their YAML front matter with this author.
    with path.open() as stream:
        if stream.readline().strip() != "---":
            return False
        for line in stream:
            if line.strip() == "---":
                break
            if line.strip() in ("author: kate-learning", 'author: "kate-learning"'):
                return True
    return False


def library(workspace, window):
    result = {}
    folder = workspace / ".overseer-learning"
    # Older builds kept a dated phone-learning journal. Undated review cursors
    # cannot establish whether a review happened during this window.
    phone = folder / "phone-call-learning.sqlite"
    if phone.exists():
        try:
            with database(phone) as db:
                for table, date in (
                    ("phone_call_episodes", "recorded_at"),
                    ("phone_call_improvement_candidates", "first_seen_at"),
                    ("phone_call_validated_lessons", "approved_at"),
                ):
                    n = db.execute(
                        f"SELECT count(*) FROM {table} WHERE {date}>=? AND {date}<?",
                        window,
                    ).fetchone()[0]
                    if n:
                        result[table] = n
        except sqlite3.Error:
            result["phone-call-learning"] = "unavailable"
    skills = workspace / ".agents/skills"
    if skills.is_dir():
        paths = [
            p
            for p in skills.glob("*/SKILL.md")
            if not p.parent.is_symlink() and not p.is_symlink()
        ]
        result["skillFiles"] = len(paths)
        result["selfMade"] = sum(is_learned(path) for path in paths)
    else:
        result["skillFiles"] = "unavailable"
    return result


def hindsight(documents, window):
    # Join only identifiers and timestamps. Do not fetch text, embeddings or bank credentials.
    sql = f"""
    BEGIN READ ONLY;
    SET LOCAL statement_timeout='20s';
    WITH raw AS (
      SELECT document_id, (metadata->>'record')::jsonb AS r, consolidated_at
      FROM memory_units WHERE bank_id='kate' AND metadata ? 'record'
    )
    SELECT coalesce(r->>'turn_id',r->>'original_id'), d.id,
      round(extract(epoch FROM d.created_at-(r->>'event_time')::timestamptz)*1000),
      round(extract(epoch FROM consolidated_at-d.created_at)*1000)
    FROM raw JOIN documents d ON d.id=raw.document_id AND d.bank_id='kate'
    WHERE r->>'system'='overseer' AND (r->>'event_time')::timestamptz >= '{window[0]}'
      AND (r->>'event_time')::timestamptz < '{window[1]}';
    COMMIT;"""
    command = """sudo -n docker exec -i vesper-collective-v2-postgres sh -c 'exec psql -X -Atq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d collective_v2'"""
    try:
        rows = subprocess.run(
            [
                "ssh",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=6",
                "overseer-updates",
                command,
            ],
            input=sql,
            text=True,
            capture_output=True,
            check=True,
            timeout=35,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return "Hindsight PostgreSQL unavailable on Vesper"
    matched, ingest, consolidation = set(), defaultdict(list), defaultdict(list)
    units = 0
    for line in rows.splitlines():
        if line.count("|") != 3:
            return "Unexpected reply from Hindsight PostgreSQL on Vesper"
        key, doc, delay, ready = line.split("|")
        if key not in documents:
            continue
        primary, lane = documents[key]
        units += 1
        if doc == primary and key not in matched:
            matched.add(key)
            ingest[lane].append(int(delay))
        if ready:
            consolidation[lane].append(int(ready))
    return {
        "receipts": len(documents),
        "matched": len(matched),
        "rawUnits": units,
        "consolidated": sum(map(len, consolidation.values())),
        "writeMs": {k: latency(v) for k, v in ingest.items()},
        "consolidationMs": {k: latency(v) for k, v in consolidation.items()},
    }


def iso(value):
    return (
        value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger", type=Path, required=True)
    parser.add_argument("--workspace", type=Path)
    parser.add_argument("--until", type=datetime.fromisoformat, required=True)
    parser.add_argument("--since", type=datetime.fromisoformat)
    parser.add_argument("--exclude-window", type=datetime.fromisoformat, nargs=2)
    args = parser.parse_args()
    window = (iso(args.since or args.until - timedelta(days=14)), iso(args.until))
    exclude = tuple(map(iso, args.exclude_window)) if args.exclude_window else ("", "")
    report = {"since": window[0], "until": window[1]}
    try:
        with database(args.ledger) as db:
            report["writes"], docs = captures(db, window, exclude)
            report["direct"], report["skills"], report["repeatedToolErrors"] = tools(
                db, window, exclude
            )
            report["nightly"] = nightly(db, window)
        report["server"] = hindsight(docs, window)
    except sqlite3.Error as error:
        report["ledger"] = "SQLite unavailable: " + str(error)
    try:
        report["library"] = (
            library(args.workspace, window)
            if args.workspace
            else "workspace unavailable"
        )
    except OSError:
        report["library"] = "workspace unavailable"
    try:
        report["diagnostics"] = diagnostics(
            args.ledger.parent / "diagnostics", window, exclude
        )
    except OSError:
        report["diagnostics"] = "diagnostics unavailable"
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
