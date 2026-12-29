import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { parseCallMotion, PhoneActions } from "./phone-actions.ts";
import type { CallMotion, MotionActivity } from "./device-tools.ts";
import { controlPrompts } from "./prompts/index.ts";

ownClock();

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

describe("parseCallMotion", () => {
  test.each(["walking", "running", "cycling", "in_vehicle", "still"] as const)(
    "accepts valid %s motion and normalizes timestamps to UTC ISO",
    (activity) => {
      const since = new Date(NOW - 10 * 60_000).toISOString().replace("Z", "+00:00");
      const observedAt = new Date(NOW).toISOString();
      expect(parseCallMotion({ activity, since, observedAt }, NOW)).toEqual({
        activity,
        since: new Date(NOW - 10 * 60_000).toISOString(),
        observedAt,
      });
    },
  );

  test("rejects non-objects and invalid activities", () => {
    for (const value of [
      null,
      undefined,
      "walking",
      [],
      new Date(),
      { activity: "driving", since: iso(-60_000), observedAt: iso(0) },
      { activity: "", since: iso(-60_000), observedAt: iso(0) },
      { since: iso(-60_000), observedAt: iso(0) },
    ])
      expect(parseCallMotion(value, NOW)).toBeUndefined();
  });

  test("rejects malformed or non-finite timestamps", () => {
    for (const value of [
      { activity: "walking", observedAt: iso(0) },
      { activity: "walking", since: 123, observedAt: iso(0) },
      { activity: "walking", since: "not-a-date", observedAt: iso(0) },
      { activity: "walking", since: iso(-60_000), observedAt: "garbage" },
    ])
      expect(parseCallMotion(value, NOW)).toBeUndefined();
  });

  test("enforces future and stale observation bounds", () => {
    expect(
      parseCallMotion({ activity: "walking", since: iso(0), observedAt: iso(5 * 60_000) }, NOW),
    ).toEqual({
      activity: "walking",
      since: iso(0),
      observedAt: iso(5 * 60_000),
    });
    expect(
      parseCallMotion({ activity: "walking", since: iso(0), observedAt: iso(5 * 60_000 + 1) }, NOW),
    ).toBeUndefined();
    expect(
      parseCallMotion(
        { activity: "walking", since: iso(-31 * 60_000), observedAt: iso(-30 * 60_000) },
        NOW,
      ),
    ).toEqual({
      activity: "walking",
      since: iso(-31 * 60_000),
      observedAt: iso(-30 * 60_000),
    });
    expect(
      parseCallMotion(
        { activity: "walking", since: iso(-31 * 60_000 - 1), observedAt: iso(-30 * 60_000 - 1) },
        NOW,
      ),
    ).toBeUndefined();
  });

  test("rejects impossible ordering beyond one minute of clock skew and clamps small skew", () => {
    const observedAt = iso(0);
    expect(parseCallMotion({ activity: "walking", since: iso(60_000), observedAt }, NOW)).toEqual({
      activity: "walking",
      since: observedAt,
      observedAt,
    });
    expect(
      parseCallMotion({ activity: "walking", since: iso(60_001), observedAt }, NOW),
    ).toBeUndefined();
  });

  test("enforces six-hour moving TTL and twenty-four-hour still TTL", () => {
    const movingActivities: MotionActivity[] = ["walking", "running", "cycling", "in_vehicle"];
    for (const activity of movingActivities) {
      expect(
        parseCallMotion({ activity, since: iso(-6 * 60 * 60_000), observedAt: iso(0) }, NOW),
      ).toBeDefined();
      expect(
        parseCallMotion({ activity, since: iso(-6 * 60 * 60_000 - 1), observedAt: iso(0) }, NOW),
      ).toBeUndefined();
    }
    expect(
      parseCallMotion(
        { activity: "still", since: iso(-24 * 60 * 60_000), observedAt: iso(0) },
        NOW,
      ),
    ).toBeDefined();
    expect(
      parseCallMotion(
        { activity: "still", since: iso(-24 * 60 * 60_000 - 1), observedAt: iso(0) },
        NOW,
      ),
    ).toBeUndefined();
  });
});

function localContextHarness() {
  const actions = new PhoneActions();
  const sent: Array<Record<string, unknown>> = [];
  const socket = {
    send(data: string) {
      sent.push(JSON.parse(data));
      return data.length;
    },
  } as unknown as Parameters<PhoneActions["send"]>[0];
  const request = async (result: unknown) => {
    const pending = actions.send(socket, "session", 1, { kind: "local_context" });
    const action = sent.at(-1)!;
    actions.receive(socket, {
      requestId: action.requestId,
      sessionId: "session",
      connectionEpoch: 1,
      result,
    });
    return await pending;
  };
  return { request };
}

describe("phone local_context motion validation", () => {
  const observedAt = new Date().toISOString();
  const motion: CallMotion = {
    activity: "walking",
    since: new Date(Date.now() - 10 * 60_000).toISOString(),
    observedAt,
  };

  test("keeps locality-only responses backwards compatible", async () => {
    const { request } = localContextHarness();
    expect(
      await request({
        status: "local_context",
        locality: " Test City ",
        observedAt,
        weatherCenter: { latitude: 1.23456, longitude: 2.34567 },
      }),
    ).toEqual({
      status: "local_context",
      locality: "Test City",
      observedAt,
      weatherCenter: { latitude: 1.2, longitude: 2.3 },
    });
  });

  test("accepts motion-only local context", async () => {
    const { request } = localContextHarness();
    expect(
      await request({
        status: "local_context",
        motion,
      }),
    ).toEqual({ status: "local_context", motion });
  });

  test("accepts combined locality and motion and keeps whichever half is valid", async () => {
    const { request } = localContextHarness();
    expect(
      await request({
        status: "local_context",
        locality: "Test City",
        observedAt,
        motion,
      }),
    ).toEqual({
      status: "local_context",
      locality: "Test City",
      observedAt,
      motion,
    });
    expect(
      await request({
        status: "local_context",
        locality: "Test City",
        observedAt,
        motion: { ...motion, activity: "flying" },
      }),
    ).toEqual({
      status: "local_context",
      locality: "Test City",
      observedAt,
    });
    expect(
      await request({
        status: "local_context",
        locality: "Bad\nLocality",
        observedAt,
        motion,
      }),
    ).toEqual({ status: "local_context", motion });
  });

  test("rejects local context with neither valid locality nor motion", async () => {
    const { request } = localContextHarness();
    expect(
      await request({
        status: "local_context",
        locality: "Test City",
        observedAt: "not-a-date",
      }),
    ).toEqual({
      status: "unavailable",
      message: "The device did not confirm the result. Check its state before retrying.",
      uncertain: true,
    });
    expect(await request({ status: "local_context", motion: null })).toMatchObject({
      status: "unavailable",
    });
  });
});

describe("control motion prompts", () => {
  const since = "2026-12-18T11:48:00.000Z";
  const observedAt = "2026-12-18T12:00:00.000Z";

  test("formats English labels, durations and guidance", () => {
    const prompts = controlPrompts("en");
    expect(prompts.motionBrief("walking", 12, since, observedAt)).toBe(
      `Phone motion state on this call: walking (about 12 minutes, since ${since}, observed ${observedAt}). Use silently to match pacing and hands-free context when moving; do not mention it unless relevant.`,
    );
    expect(prompts.motionBrief("in_vehicle", 180, since, observedAt)).toContain(
      "in a vehicle (about 3 hours, since",
    );
    expect(prompts.motionBrief("still", 1, since, observedAt)).toContain(
      `stationary (since ${since}`,
    );
    expect(prompts.motionBrief("running", 2, since, observedAt)).toContain("about 2 minutes");
  });

  test("formats Spanish labels, durations and guidance", () => {
    const prompts = controlPrompts("es-ES");
    expect(prompts.motionBrief("running", 10, since, observedAt)).toBe(
      `Estado de movimiento del teléfono en esta llamada: corriendo (unos 10 minutos, desde ${since}, observado ${observedAt}). Úsalo en silencio para adaptar el ritmo y el contexto sin pantallas al moverse; no lo menciones salvo que venga al caso.`,
    );
    expect(prompts.motionBrief("in_vehicle", 180, since, observedAt)).toContain(
      "en un vehículo (unas 3 horas, desde",
    );
    expect(prompts.motionBrief("still", 1, since, observedAt)).toContain(`quieta (desde ${since}`);
  });
});
