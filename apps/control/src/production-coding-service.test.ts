import { afterEach, describe, expect, test } from "bun:test";
import { createControlService } from "./service.ts";
import {
  PRODUCTION_CODING_CONFIRMATION,
  PRODUCTION_CODING_RECOVERY_CONFIRMATION,
  PRODUCTION_CODING_LEASE_HEADER,
} from "./production-coding-lease.ts";

const services: Array<ReturnType<typeof createControlService>> = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
});

describe("production coding lease service boundary", () => {
  test("requires admin auth, exact fixed request shape, and opaque lease possession", async () => {
    const calls: string[] = [];
    const service = createControlService({
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin"
          ? { kind: "admin" as const }
          : false,
      async prepareProductionCodingLease(runId) {
        calls.push(`prepare:${runId}`);
        return { credential: "opaque", status: { runId, state: "prepared" } };
      },
      async recoverProductionCodingLease(runId) {
        calls.push(`recover:${runId}`);
        return { runId, state: "cleaned" };
      },
      async productionCodingLeaseStatus(credential) {
        calls.push(`status:${credential}`);
        if (credential !== "opaque") throw new Error("Unknown production coding lease");
        return { runId: "run-1", state: "bound" };
      },
      async releaseProductionCodingLease(credential) {
        calls.push(`release:${credential}`);
        return { runId: "run-1", state: "cleaned" };
      },
    });
    services.push(service);
    const base = `http://127.0.0.1:${service.port}`;
    const unauthorized = await fetch(`${base}/v1/acceptance/production-coding-leases`, {
      method: "POST",
      body: "{}",
    });
    expect(unauthorized.status).toBe(401);

    const extraAuthority = await fetch(`${base}/v1/acceptance/production-coding-leases`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        confirmation: PRODUCTION_CODING_CONFIRMATION,
        runId: "run-1",
        instruction: "caller supplied",
      }),
    });
    expect(extraAuthority.status).toBe(400);
    expect(calls).toEqual([]);

    const invalidRecovery = await fetch(`${base}/v1/acceptance/production-coding-leases/recovery`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmation: "wrong", runId: "run-1" }),
    });
    expect(invalidRecovery.status).toBe(400);
    expect(calls).toEqual([]);

    const recovered = await fetch(`${base}/v1/acceptance/production-coding-leases/recovery`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        confirmation: PRODUCTION_CODING_RECOVERY_CONFIRMATION,
        runId: "run-1",
      }),
    });
    expect(await recovered.json()).toEqual({ runId: "run-1", state: "cleaned" });

    const prepared = await fetch(`${base}/v1/acceptance/production-coding-leases`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmation: PRODUCTION_CODING_CONFIRMATION, runId: "run-1" }),
    });
    expect(prepared.status).toBe(201);
    expect(await prepared.json()).toMatchObject({ credential: "opaque" });

    const missingLease = await fetch(`${base}/v1/acceptance/production-coding-leases/current`, {
      headers: { Authorization: "Bearer admin" },
    });
    expect(missingLease.status).toBe(400);
    const status = await fetch(`${base}/v1/acceptance/production-coding-leases/current`, {
      headers: {
        Authorization: "Bearer admin",
        [PRODUCTION_CODING_LEASE_HEADER]: "opaque",
      },
    });
    expect(await status.json()).toEqual({ runId: "run-1", state: "bound" });
    const released = await fetch(`${base}/v1/acceptance/production-coding-leases/current`, {
      method: "DELETE",
      headers: {
        Authorization: "Bearer admin",
        [PRODUCTION_CODING_LEASE_HEADER]: "opaque",
      },
    });
    expect(await released.json()).toEqual({ runId: "run-1", state: "cleaned" });
    expect(calls).toEqual([
      "recover:run-1",
      "prepare:run-1",
      "status:",
      "status:opaque",
      "release:opaque",
    ]);
  });
});
