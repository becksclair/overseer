import { expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  desktopStatusEvidence,
  desktopTelemetry,
  desktopTraceLimit,
  projectDesktopEvent,
  type DesktopEvent,
} from "./desktop-telemetry";

function withProfile(run: (path: string) => void) {
  const profile = mkdtempSync(join(tmpdir(), "overseer-desktop-eval-"));
  const previous = process.env.OVERSEER_DESKTOP_EVAL_TRACE;
  try {
    const path = join(profile, "trace.jsonl");
    process.env.OVERSEER_DESKTOP_EVAL_TRACE = path;
    run(path);
  } finally {
    if (previous === undefined) delete process.env.OVERSEER_DESKTOP_EVAL_TRACE;
    else process.env.OVERSEER_DESKTOP_EVAL_TRACE = previous;
    rmSync(profile, { recursive: true, force: true });
  }
}

test("the trace distinguishes historical listing reuse from a fresh read without disclosing names", () => {
  const prior: DesktopEvent = { kind: "capture", operation: "list_folder", status: "historical" };
  expect(projectDesktopEvent({ ...prior, folderName: "private" } as DesktopEvent)).toEqual(prior);
  expect(projectDesktopEvent(prior, true)).toEqual(prior);
});

test("synthetic trace is opt-in, private and built from a closed vocabulary", () => {
  withProfile((path) => {
    const event = {
      kind: "action",
      status: "ok",
      id: "private",
      stepId: "private-step",
      operation: "private",
      inputTokens: "private",
      payload: "private",
      atMs: 42,
    } as unknown as DesktopEvent;
    delete process.env.OVERSEER_DESKTOP_EVAL_TRACE;
    desktopTelemetry(event);
    process.env.OVERSEER_DESKTOP_EVAL_TRACE = path;
    desktopTelemetry({ ...event, kind: "private" } as unknown as DesktopEvent);
    desktopTelemetry({ ...event, status: "private" } as unknown as DesktopEvent);
    expect(existsSync(path)).toBeFalse();
    desktopTelemetry(event);
    desktopTelemetry({ ...event, kind: "readback", status: "verified", operation: "verify" });
    const trace = readFileSync(path, "utf8");
    expect(trace).not.toContain("private");
    const rows = trace
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0].atMs).toBeGreaterThan(42);
    expect(rows[0].id).toBe(rows[1].id);
    expect(rows[0].stepId).not.toBe(rows[1].id);
    expect(rows[1].operation).toBe("verify");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

test("the words of a status stay beside a synthetic trace, and nowhere without one", () => {
  withProfile((path) => {
    const words = join(dirname(path), "status-replies.jsonl");
    const status = { kind: "reply", content: "Working in Notes on “private request”." } as const;
    delete process.env.OVERSEER_DESKTOP_EVAL_TRACE;
    desktopStatusEvidence(status);
    expect(existsSync(words)).toBeFalse();
    process.env.OVERSEER_DESKTOP_EVAL_TRACE = path;
    desktopTelemetry({ kind: "route", operation: "status" });
    desktopStatusEvidence(status);
    expect(readFileSync(path, "utf8")).not.toContain("private");
    expect(JSON.parse(readFileSync(words, "utf8"))).toEqual({
      atMs: expect.any(Number),
      ...status,
    });
    expect(statSync(words).mode & 0o777).toBe(0o600);
  });
});

test("rejects links, ordinary profiles and full files without interrupting the caller", () => {
  withProfile((path) => {
    const target = path + ".fixture";
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, path);
    desktopTelemetry({ kind: "request" });
    const hardlink = path + ".jsonl";
    linkSync(target, hardlink);
    process.env.OVERSEER_DESKTOP_EVAL_TRACE = hardlink;
    desktopTelemetry({ kind: "request" });
    expect(statSync(target).size).toBe(0);
    const ordinary = mkdtempSync(join(tmpdir(), "overseer-other-"));
    try {
      const other = join(ordinary, "trace.jsonl");
      process.env.OVERSEER_DESKTOP_EVAL_TRACE = other;
      desktopTelemetry({ kind: "request" });
      expect(existsSync(other)).toBeFalse();
    } finally {
      rmSync(ordinary, { recursive: true });
    }
    const full = path + ".full.jsonl";
    writeFileSync(full, Buffer.alloc(desktopTraceLimit - 1), { mode: 0o600 });
    process.env.OVERSEER_DESKTOP_EVAL_TRACE = full;
    desktopTelemetry({ kind: "request" });
    expect(statSync(full).size).toBe(desktopTraceLimit - 1);
  });
});

test("routing evidence keeps only fixed decisions and hold transitions on the private timeline", () => {
  for (const operation of [
    "uncertain",
    "conversation",
    "missing_handoff",
    "no_transcript",
    "status",
    "disabled",
    "stale",
    "ordinary",
    "read",
    "action",
    "instant",
    "stop",
  ])
    expect(projectDesktopEvent({ kind: "route", operation }, true)).toEqual({
      kind: "route",
      operation,
    });
  for (const operation of ["start", "resume", "replace", "cancel"])
    expect(projectDesktopEvent({ kind: "hold", operation }, true)).toEqual({
      kind: "hold",
      operation,
    });
  for (const operation of ["press_key", "private context", "ordinary text", "__proto__"])
    expect(projectDesktopEvent({ kind: "route", operation }, true)).not.toHaveProperty("operation");
  expect(projectDesktopEvent({ kind: "action", operation: "uncertain" })).not.toHaveProperty(
    "operation",
  );
});

test("keeps a fixed refusal code only on blocked desktop steps, including replay", () => {
  for (const replay of [false, true]) {
    const blocked = {
      kind: "capture",
      status: "blocked",
      operation: "draw",
      refusal: "ActionRequiresPhysicalInput",
    } as const;
    expect(projectDesktopEvent(blocked, replay)).toEqual(blocked);
    expect(
      projectDesktopEvent(
        { ...blocked, kind: "failure", operation: "move_file", refusal: "DestinationExists" },
        replay,
      ),
    ).toHaveProperty("refusal", "DestinationExists");
    for (const refusal of ["PermissionRequired: private", "constructor", "__proto__", "secret", ""])
      expect(projectDesktopEvent({ ...blocked, refusal }, replay)).not.toHaveProperty("refusal");
    expect(projectDesktopEvent({ ...blocked, status: "ok" }, replay)).not.toHaveProperty("refusal");
    expect(projectDesktopEvent({ ...blocked, kind: "action" }, replay)).not.toHaveProperty(
      "refusal",
    );
    expect(projectDesktopEvent({ ...blocked, operation: "private" }, replay)).not.toHaveProperty(
      "refusal",
    );
  }
});

test("keeps a fixed cause only beside the refusal of a blocked capture, including replay", () => {
  const blocked = {
    kind: "capture",
    status: "blocked",
    operation: "type_text",
    refusal: "ActionUnsupportedForEnvironment",
    cause: "protected",
  } as const;
  for (const replay of [false, true]) {
    expect(projectDesktopEvent(blocked, replay)).toEqual(blocked);
    for (const cause of ["protected: private", "unrecognized", "constructor", "__proto__", ""])
      expect(projectDesktopEvent({ ...blocked, cause }, replay)).not.toHaveProperty("cause");
    const misplaced: Partial<DesktopEvent>[] = [
      { status: "ok" },
      { kind: "failure" },
      { kind: "action" },
      { kind: "readback" },
      { operation: "private" },
      { refusal: "private" },
      { refusal: undefined },
    ];
    for (const change of misplaced)
      expect(projectDesktopEvent({ ...blocked, ...change }, replay)).not.toHaveProperty("cause");
  }
});

test("names a rejection stage only on a failure, also on replay", () => {
  for (const operation of ["raw_arguments", "host_invoke", "authority"]) {
    expect(projectDesktopEvent({ kind: "failure", status: "failed", operation })).toEqual({
      kind: "failure",
      status: "failed",
      operation,
    });
    expect(projectDesktopEvent({ kind: "action", operation }, true)).not.toHaveProperty(
      "operation",
    );
  }
  for (const operation of ["raw_arguments: private", "toString", "private"])
    expect(projectDesktopEvent({ kind: "failure", operation })).not.toHaveProperty("operation");
});

test("a model request keeps only its turn number and phase, including on replay", () => {
  for (const status of ["start", "progress"] as const) {
    const event: DesktopEvent = { kind: "model", status, attempt: 2 };
    for (const replay of [false, true])
      expect(
        projectDesktopEvent(
          { ...event, operation: "private", text: "private" } as DesktopEvent,
          replay,
        ),
      ).toEqual(event);
  }
});
