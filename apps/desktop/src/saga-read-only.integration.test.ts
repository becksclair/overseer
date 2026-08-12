import { expect, test } from "bun:test";
import {
  controlHttpBaseUrl,
  resolveDesktopControlRoute,
  SAGA_INTEGRATION_OPT_IN,
} from "./control-routing";

const enabled =
  process.env.OVERSEER_SAGA_INTEGRATION_READ_ONLY === SAGA_INTEGRATION_OPT_IN &&
  process.env.OVERSEER_SAGA_INTEGRATION_RUNNER === "1";
const sagaTest = enabled ? test : test.skip;

sagaTest("local desktop configuration reaches Saga through read-only endpoints", async () => {
  const route = resolveDesktopControlRoute(false, process.env);
  expect(route.environment).toBe("saga-integration");
  const base = controlHttpBaseUrl(route);
  const health = await fetch(new URL("/health", base), { signal: AbortSignal.timeout(5_000) });
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ ok: true });

  const sessions = await fetch(new URL("/v1/sessions?limit=50", base), {
    headers: { Authorization: `Bearer ${route.token}` },
    signal: AbortSignal.timeout(5_000),
  });
  expect(sessions.status).toBe(200);
  const page = (await sessions.json()) as {
    sessions?: unknown;
    nextCursor?: unknown;
    hasMore?: unknown;
  };
  expect(Array.isArray(page.sessions)).toBe(true);
  expect(typeof page.hasMore).toBe("boolean");
  expect(page.nextCursor === null || typeof page.nextCursor === "string").toBe(true);

  const status = await fetch(new URL("/v1/sessions/status", base), {
    headers: { Authorization: `Bearer ${route.token}` },
    signal: AbortSignal.timeout(5_000),
  });
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({
    hasSessions: expect.any(Boolean),
    hasOutstandingWork: expect.any(Boolean),
    hasNonFinalizedDeletions: expect.any(Boolean),
    deleteAllEligible: expect.any(Boolean),
    deleteAllBlockers: expect.any(Array),
  });
});
