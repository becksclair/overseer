import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { androidEnrollmentQrSchema, ANDROID_ENROLLMENT_TTL_MS } from "@overseer/protocol";
import { AndroidEnrollmentLedger } from "./ledger-android-enrollment.ts";

const databases: Database[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function transaction<T>(database: Database, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function enrollment(): AndroidEnrollmentLedger {
  const database = new Database(":memory:", { strict: true });
  databases.push(database);
  const domain = new AndroidEnrollmentLedger(database, (operation) =>
    transaction(database, operation),
  );
  domain.migrateAndroidEnrollment();
  return domain;
}

function issue(domain: AndroidEnrollmentLedger, displayName: string, now = 1_000) {
  return androidEnrollmentQrSchema.parse(
    JSON.parse(
      domain.createAndroidEnrollmentTicket(
        { origin: "https://overseer.example.ts/", displayName },
        now,
      ).payload,
    ),
  );
}

describe("Android enrollment ledger", () => {
  test("issues, enrolls, authenticates, lists, and revokes a device", () => {
    const domain = enrollment();
    const qr = issue(domain, "Bex phone");
    expect(Date.parse(qr.expiresAt)).toBe(1_000 + ANDROID_ENROLLMENT_TTL_MS);

    const exchange = {
      ticket: qr.ticket,
      deviceId: "8aacdf44-29aa-4a1f-bd7d-45f5d62c9c4e",
      displayName: qr.displayName,
      credential: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };
    expect(domain.enrollAndroidDevice(exchange, 2_000)).toMatchObject({
      deviceId: exchange.deviceId,
      displayName: exchange.displayName,
      status: "active",
      createdAt: new Date(2_000).toISOString(),
    });
    expect(domain.authenticateAndroidDevice(exchange.credential)?.deviceId).toBe(exchange.deviceId);
    expect(domain.androidDevices()).toHaveLength(1);

    expect(domain.revokeAndroidDevice(exchange.deviceId, 3_000)).toMatchObject({
      deviceId: exchange.deviceId,
      status: "revoked",
      revokedAt: new Date(3_000).toISOString(),
    });
    expect(domain.authenticateAndroidDevice(exchange.credential)).toBeUndefined();
    expect(domain.revokeAndroidDevice(exchange.deviceId, 4_000).revokedAt).toBe(
      new Date(3_000).toISOString(),
    );
  });

  test("rejects failed authentication, expired tickets, and reused tickets", () => {
    const domain = enrollment();
    const expired = issue(domain, "Expired", 1_000);
    expect(domain.authenticateAndroidDevice("wrong-credential")).toBeUndefined();
    expect(() =>
      domain.enrollAndroidDevice(
        {
          ticket: expired.ticket,
          deviceId: "68acd651-8d30-4667-b0ef-907180f0ca9f",
          displayName: expired.displayName,
          credential: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
        Date.parse(expired.expiresAt) + 1,
      ),
    ).toThrow("Enrollment ticket is invalid, expired, or already used");

    const reused = issue(domain, "Reused", 2_000);
    const exchange = {
      ticket: reused.ticket,
      deviceId: "b9d7a9db-4be6-4d4f-8df0-4cc8cde91d6f",
      displayName: reused.displayName,
      credential: "ccccccccccccccccccccccccccccccccccccccccccc",
    };
    domain.enrollAndroidDevice(exchange, 2_001);
    expect(() => domain.enrollAndroidDevice(exchange, 2_002)).toThrow(
      "Enrollment ticket is invalid, expired, or already used",
    );
  });

  test("rolls back device insertion and ticket consumption together", () => {
    const domain = enrollment();
    const first = issue(domain, "First", 1_000);
    const deviceId = "48a1c2a8-821a-4ea5-bfed-96c2bd2de5c1";
    domain.enrollAndroidDevice(
      {
        ticket: first.ticket,
        deviceId,
        displayName: first.displayName,
        credential: "ddddddddddddddddddddddddddddddddddddddddddd",
      },
      1_001,
    );

    const retry = issue(domain, "Retry", 2_000);
    expect(() =>
      domain.enrollAndroidDevice(
        {
          ticket: retry.ticket,
          deviceId,
          displayName: retry.displayName,
          credential: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        },
        2_001,
      ),
    ).toThrow();
    expect(
      domain.enrollAndroidDevice(
        {
          ticket: retry.ticket,
          deviceId: "b6ea9b4d-c452-4920-9a2d-a21678d36f04",
          displayName: retry.displayName,
          credential: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        },
        2_002,
      ).status,
    ).toBe("active");
    expect(domain.androidDevices()).toHaveLength(2);
  });
});
