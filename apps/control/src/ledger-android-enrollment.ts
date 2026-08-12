import { Database } from "bun:sqlite";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  ANDROID_ENROLLMENT_TTL_MS,
  ANDROID_ENROLLMENT_VERSION,
  type AndroidEnrollmentExchange,
  type AndroidEnrollmentTicketRequest,
  type EnrolledAndroidDevice,
} from "@overseer/protocol";

export type AndroidEnrollmentTransaction = <T>(operation: () => T) => T;

type AndroidDeviceRow = {
  device_id: string;
  display_name: string;
  status: "active" | "revoked";
  created_at: string;
  revoked_at: string | null;
};

type AndroidCredentialRow = AndroidDeviceRow & { credential_hash: string };

type AndroidEnrollmentTicketRow = {
  ticket_hash: string;
  display_name: string;
  expires_at: number;
  consumed_at: string | null;
};

function credentialHash(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function credentialMatches(expectedHash: string, value: string): boolean {
  const expectedBytes = Buffer.from(expectedHash, "hex");
  const actualBytes = Buffer.from(credentialHash(value), "hex");
  return (
    expectedBytes.byteLength === actualBytes.byteLength &&
    timingSafeEqual(expectedBytes, actualBytes)
  );
}

function generateTicket(): string {
  return randomBytes(32).toString("base64url");
}

function androidDevice(row: AndroidDeviceRow): EnrolledAndroidDevice {
  return {
    deviceId: row.device_id,
    displayName: row.display_name,
    status: row.status,
    createdAt: row.created_at,
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
  };
}

export class AndroidEnrollmentLedger {
  readonly #database: Database;
  readonly #transaction: AndroidEnrollmentTransaction;

  constructor(database: Database, transaction: AndroidEnrollmentTransaction) {
    this.#database = database;
    this.#transaction = transaction;
  }

  migrateAndroidEnrollment(): void {
    this.#transaction(() => {
      this.#database.exec(`
        CREATE TABLE IF NOT EXISTS android_enrollment_tickets (
          ticket_hash TEXT PRIMARY KEY,
          origin TEXT NOT NULL,
          display_name TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          consumed_at TEXT,
          created_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS android_devices (
          device_id TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          credential_hash TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('active','revoked')),
          created_at TEXT NOT NULL,
          revoked_at TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS android_devices_status
          ON android_devices(status, device_id);
        PRAGMA user_version = 15;
      `);
    });
  }

  createAndroidEnrollmentTicket(
    request: AndroidEnrollmentTicketRequest,
    now = Date.now(),
  ): { payload: string; expiresAt: string } {
    const ticket = generateTicket();
    const expiresAtMs = now + ANDROID_ENROLLMENT_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const createdAt = new Date(now).toISOString();
    this.#database
      .query(`
        INSERT INTO android_enrollment_tickets (
          ticket_hash, origin, display_name, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `)
      .run(credentialHash(ticket), request.origin, request.displayName, expiresAtMs, createdAt);
    return {
      payload: JSON.stringify({
        version: ANDROID_ENROLLMENT_VERSION,
        origin: request.origin,
        displayName: request.displayName,
        ticket,
        expiresAt,
      }),
      expiresAt,
    };
  }

  enrollAndroidDevice(request: AndroidEnrollmentExchange, now = Date.now()): EnrolledAndroidDevice {
    return this.#transaction(() => {
      const ticketHash = credentialHash(request.ticket);
      const ticket = this.#database
        .query<AndroidEnrollmentTicketRow, [string]>(`
          SELECT ticket_hash, display_name, expires_at, consumed_at
          FROM android_enrollment_tickets
          WHERE ticket_hash = ?
        `)
        .get(ticketHash);
      if (
        !ticket ||
        !credentialMatches(ticket.ticket_hash, request.ticket) ||
        ticket.consumed_at !== null ||
        ticket.expires_at < now
      )
        throw new Error("Enrollment ticket is invalid, expired, or already used");
      if (ticket.display_name !== request.displayName)
        throw new Error("Enrollment display name does not match the ticket");
      const createdAt = new Date(now).toISOString();
      this.#database
        .query(`
          INSERT INTO android_devices (
            device_id, display_name, credential_hash, status, created_at
          ) VALUES (?, ?, ?, 'active', ?)
        `)
        .run(request.deviceId, request.displayName, credentialHash(request.credential), createdAt);
      const consumed = this.#database
        .query(`
          UPDATE android_enrollment_tickets
          SET consumed_at = ?
          WHERE ticket_hash = ? AND consumed_at IS NULL AND expires_at >= ?
        `)
        .run(createdAt, ticketHash, now);
      if (consumed.changes !== 1) throw new Error("Enrollment ticket was consumed concurrently");
      return {
        deviceId: request.deviceId,
        displayName: request.displayName,
        status: "active",
        createdAt,
      };
    });
  }

  authenticateAndroidDevice(credential: string): EnrolledAndroidDevice | undefined {
    if (!credential) return undefined;
    const rows = this.#database
      .query<AndroidCredentialRow, []>(`
        SELECT device_id, display_name, credential_hash, status, created_at, revoked_at
        FROM android_devices
        WHERE status = 'active'
      `)
      .all();
    const row = rows.find(({ credential_hash }) => credentialMatches(credential_hash, credential));
    return row ? androidDevice(row) : undefined;
  }

  androidDevices(): EnrolledAndroidDevice[] {
    return this.#database
      .query<AndroidDeviceRow, []>(`
        SELECT device_id, display_name, status, created_at, revoked_at
        FROM android_devices
        ORDER BY created_at DESC, device_id DESC
      `)
      .all()
      .map(androidDevice);
  }

  revokeAndroidDevice(deviceId: string, now = Date.now()): EnrolledAndroidDevice {
    const revokedAt = new Date(now).toISOString();
    const changed = this.#database
      .query(`
        UPDATE android_devices
        SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?)
        WHERE device_id = ? AND status = 'active'
      `)
      .run(revokedAt, deviceId);
    const row = this.#database
      .query<AndroidDeviceRow, [string]>(`
        SELECT device_id, display_name, status, created_at, revoked_at
        FROM android_devices WHERE device_id = ?
      `)
      .get(deviceId);
    if (!row) throw new Error(`Unknown Android device ${deviceId}`);
    if (changed.changes === 0 && row.status !== "revoked")
      throw new Error(`Unable to revoke Android device ${deviceId}`);
    return androidDevice(
      row.status === "revoked" ? row : { ...row, status: "revoked", revoked_at: revokedAt },
    );
  }
}
