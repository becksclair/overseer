import type { Database } from "bun:sqlite";
import {
  DEFAULT_PHONE_LINE_SETTINGS,
  phoneLineSettingsSchema,
  type PhoneLineSettings,
} from "@overseer/protocol";

/**
 * Non-secret Phone Line settings persisted in SQLite.
 * The owner spoken passphrase is NEVER stored here — it lives encrypted in `PhoneLinePassphraseStore`.
 */
export type PhoneLineSettingsRecord = Omit<
  PhoneLineSettings,
  "hasOwnerPassphrase" | "routing" | "recordingUnavailable"
>;
export type PhoneLineSettingsWrite = Omit<
  PhoneLineSettingsRecord,
  | "revision"
  | "askOwnerPassphrase"
  | "audioBackend"
  | "fullLineDeviceId"
  | "outboundCompanionDeviceId"
  | "defaultOutboundDeviceRole"
  | "allowBluetoothListenIn"
> & {
  askOwnerPassphrase?: PhoneLineSettingsRecord["askOwnerPassphrase"];
  audioBackend?: PhoneLineSettingsRecord["audioBackend"];
  fullLineDeviceId?: PhoneLineSettingsRecord["fullLineDeviceId"];
  outboundCompanionDeviceId?: PhoneLineSettingsRecord["outboundCompanionDeviceId"];
  defaultOutboundDeviceRole?: PhoneLineSettingsRecord["defaultOutboundDeviceRole"];
  allowBluetoothListenIn?: PhoneLineSettingsRecord["allowBluetoothListenIn"];
};

type PhoneLineSettingsRow = {
  inbound_persona_id: string;
  inbound_voice: string | null;
  outbound_persona_id: string;
  outbound_voice: string | null;
  marta_surname: string;
  kate_surname: string;
  owner_phone_numbers_json: string;
  owner_number_test_bypass: number;
  verify_owner_number: number;
  pa_calendar_name: string;
  pa_calendar_id: string | null;
  answer_ring_delay: number;
  audio_backend: string;
  full_line_device_id: string | null;
  outbound_companion_device_id: string | null;
  default_outbound_device_role: string;
  record_phone_calls: number;
  allow_bluetooth_listen_in: number;
  revision: number;
};

export function migratePhoneLineSettings(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS phone_recording_choices (
      session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL CHECK (enabled IN (0,1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS phone_line_settings (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      inbound_persona_id TEXT NOT NULL,
      inbound_voice TEXT,
      outbound_persona_id TEXT NOT NULL,
      outbound_voice TEXT,
      marta_surname TEXT NOT NULL,
      kate_surname TEXT NOT NULL,
      owner_phone_numbers_json TEXT NOT NULL CHECK (json_valid(owner_phone_numbers_json)),
      owner_number_test_bypass INTEGER NOT NULL CHECK (owner_number_test_bypass IN (0, 1)),
      pa_calendar_name TEXT NOT NULL,
      pa_calendar_id TEXT,
      answer_ring_delay INTEGER NOT NULL CHECK (answer_ring_delay BETWEEN 0 AND 10),
      audio_backend TEXT NOT NULL DEFAULT 'auto' CHECK (audio_backend IN ('auto', 'native', 'vocalis')),
      full_line_device_id TEXT,
      outbound_companion_device_id TEXT,
      default_outbound_device_role TEXT NOT NULL DEFAULT 'auto' CHECK (default_outbound_device_role IN ('auto', 'full_line', 'outbound_companion')),
      allow_bluetooth_listen_in INTEGER NOT NULL DEFAULT 0 CHECK (allow_bluetooth_listen_in IN (0, 1)),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
  const existingColumns = database
    .query<{ name: string }, []>(`PRAGMA table_info(phone_line_settings)`)
    .all();
  const hasColumn = (name: string) => existingColumns.some((column) => column.name === name);
  if (!hasColumn("verify_owner_number")) {
    database.exec(
      `ALTER TABLE phone_line_settings ADD COLUMN verify_owner_number INTEGER NOT NULL DEFAULT 0 CHECK (verify_owner_number IN (0, 1))`,
    );
  }
  if (!hasColumn("audio_backend")) {
    database.exec(
      `ALTER TABLE phone_line_settings ADD COLUMN audio_backend TEXT NOT NULL DEFAULT 'auto' CHECK (audio_backend IN ('auto', 'native', 'vocalis'))`,
    );
  }
  if (!hasColumn("full_line_device_id")) {
    database.exec(`ALTER TABLE phone_line_settings ADD COLUMN full_line_device_id TEXT`);
  }
  if (!hasColumn("outbound_companion_device_id")) {
    database.exec(`ALTER TABLE phone_line_settings ADD COLUMN outbound_companion_device_id TEXT`);
  }
  if (!hasColumn("default_outbound_device_role")) {
    database.exec(
      `ALTER TABLE phone_line_settings ADD COLUMN default_outbound_device_role TEXT NOT NULL DEFAULT 'auto' CHECK (default_outbound_device_role IN ('auto', 'full_line', 'outbound_companion'))`,
    );
  }
  if (!hasColumn("record_phone_calls")) {
    database.exec(
      "ALTER TABLE phone_line_settings ADD COLUMN record_phone_calls INTEGER NOT NULL DEFAULT 0 CHECK (record_phone_calls IN (0, 1))",
    );
  }
  if (!hasColumn("allow_bluetooth_listen_in")) {
    database.exec(
      `ALTER TABLE phone_line_settings ADD COLUMN allow_bluetooth_listen_in INTEGER NOT NULL DEFAULT 0 CHECK (allow_bluetooth_listen_in IN (0, 1))`,
    );
  }
  database
    .query(
      `INSERT OR IGNORE INTO phone_line_settings (
        singleton,
        inbound_persona_id,
        inbound_voice,
        outbound_persona_id,
        outbound_voice,
        marta_surname,
        kate_surname,
        owner_phone_numbers_json,
        owner_number_test_bypass,
        pa_calendar_name,
        pa_calendar_id,
        answer_ring_delay,
        audio_backend,
        full_line_device_id,
        outbound_companion_device_id,
        default_outbound_device_role,
        allow_bluetooth_listen_in,
        revision,
        updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    )
    .run(
      DEFAULT_PHONE_LINE_SETTINGS.inboundPersonaId,
      DEFAULT_PHONE_LINE_SETTINGS.inboundVoice,
      DEFAULT_PHONE_LINE_SETTINGS.outboundPersonaId,
      DEFAULT_PHONE_LINE_SETTINGS.outboundVoice,
      DEFAULT_PHONE_LINE_SETTINGS.martaSurname,
      DEFAULT_PHONE_LINE_SETTINGS.kateSurname,
      JSON.stringify(DEFAULT_PHONE_LINE_SETTINGS.ownerPhoneNumbers),
      DEFAULT_PHONE_LINE_SETTINGS.ownerNumberTestBypass ? 1 : 0,
      DEFAULT_PHONE_LINE_SETTINGS.paCalendarName,
      DEFAULT_PHONE_LINE_SETTINGS.paCalendarId,
      DEFAULT_PHONE_LINE_SETTINGS.answerRingDelay,
      DEFAULT_PHONE_LINE_SETTINGS.audioBackend,
      DEFAULT_PHONE_LINE_SETTINGS.fullLineDeviceId,
      DEFAULT_PHONE_LINE_SETTINGS.outboundCompanionDeviceId,
      DEFAULT_PHONE_LINE_SETTINGS.defaultOutboundDeviceRole,
      DEFAULT_PHONE_LINE_SETTINGS.allowBluetoothListenIn ? 1 : 0,
      new Date().toISOString(),
    );
}

export function readPhoneLineSettings(database: Database): PhoneLineSettingsRecord {
  const row = database
    .query<PhoneLineSettingsRow, []>(
      `SELECT
        inbound_persona_id,
        inbound_voice,
        outbound_persona_id,
        outbound_voice,
        marta_surname,
        kate_surname,
        owner_phone_numbers_json,
        owner_number_test_bypass,
        verify_owner_number,
        pa_calendar_name,
        pa_calendar_id,
        answer_ring_delay,
        audio_backend,
        full_line_device_id,
        outbound_companion_device_id,
        default_outbound_device_role,
        record_phone_calls,
        allow_bluetooth_listen_in,
        revision
      FROM phone_line_settings
      WHERE singleton = 1`,
    )
    .get();
  if (row === null) throw new Error("Missing phone line settings");
  const parsed = phoneLineSettingsSchema.parse({
    revision: row.revision,
    inboundPersonaId: row.inbound_persona_id,
    inboundVoice: row.inbound_voice,
    outboundPersonaId: row.outbound_persona_id,
    outboundVoice: row.outbound_voice,
    martaSurname: row.marta_surname,
    kateSurname: row.kate_surname,
    ownerPhoneNumbers: JSON.parse(row.owner_phone_numbers_json),
    ownerNumberTestBypass: row.owner_number_test_bypass === 1,
    askOwnerPassphrase: row.verify_owner_number === 1,
    paCalendarName: row.pa_calendar_name,
    paCalendarId: row.pa_calendar_id,
    answerRingDelay: row.answer_ring_delay,
    audioBackend: row.audio_backend,
    fullLineDeviceId: row.full_line_device_id,
    outboundCompanionDeviceId: row.outbound_companion_device_id,
    defaultOutboundDeviceRole: row.default_outbound_device_role,
    recordPhoneCalls: row.record_phone_calls === 1,
    allowBluetoothListenIn: row.allow_bluetooth_listen_in === 1,
    hasOwnerPassphrase: false,
  });
  const { hasOwnerPassphrase: _ignored, ...record } = parsed;
  return record;
}

/**
 * Replaces the Phone Line settings if they are still at `expectedRevision`; call inside a
 * transaction.
 */
export function writePhoneLineSettings(
  database: Database,
  expectedRevision: number,
  next: PhoneLineSettingsWrite,
): PhoneLineSettingsRecord {
  const current = readPhoneLineSettings(database);
  if (current.revision !== expectedRevision) {
    throw Object.assign(
      new Error(`Phone line settings revision is ${current.revision}, not ${expectedRevision}`),
      { code: "revision_conflict" },
    );
  }
  const dedupedNumbers = [...new Set(next.ownerPhoneNumbers)];
  const nextAskOwnerPassphrase = next.askOwnerPassphrase ?? current.askOwnerPassphrase;
  const nextAudioBackend = next.audioBackend ?? current.audioBackend;
  const nextFullLineDeviceId =
    next.fullLineDeviceId !== undefined ? next.fullLineDeviceId : current.fullLineDeviceId;
  const nextOutboundCompanionDeviceId =
    next.outboundCompanionDeviceId !== undefined
      ? next.outboundCompanionDeviceId
      : current.outboundCompanionDeviceId;
  const nextDefaultOutboundDeviceRole =
    next.defaultOutboundDeviceRole ?? current.defaultOutboundDeviceRole;
  const nextAllowBluetoothListenIn =
    next.allowBluetoothListenIn !== undefined
      ? next.allowBluetoothListenIn
      : current.allowBluetoothListenIn;
  const updated = database
    .query(
      `UPDATE phone_line_settings
       SET inbound_persona_id = ?,
           inbound_voice = ?,
           outbound_persona_id = ?,
           outbound_voice = ?,
           marta_surname = ?,
           kate_surname = ?,
           owner_phone_numbers_json = ?,
           owner_number_test_bypass = ?,
           verify_owner_number = ?,
           pa_calendar_name = ?,
           pa_calendar_id = ?,
           answer_ring_delay = ?,
           audio_backend = ?,
           full_line_device_id = ?,
           outbound_companion_device_id = ?,
           default_outbound_device_role = ?,
           record_phone_calls = ?,
           allow_bluetooth_listen_in = ?,
           revision = revision + 1,
           updated_at = ?
       WHERE singleton = 1 AND revision = ?`,
    )
    .run(
      next.inboundPersonaId,
      next.inboundVoice,
      next.outboundPersonaId,
      next.outboundVoice,
      next.martaSurname,
      next.kateSurname,
      JSON.stringify(dedupedNumbers),
      next.ownerNumberTestBypass ? 1 : 0,
      nextAskOwnerPassphrase ? 1 : 0,
      next.paCalendarName,
      next.paCalendarId,
      next.answerRingDelay,
      nextAudioBackend,
      nextFullLineDeviceId,
      nextOutboundCompanionDeviceId,
      nextDefaultOutboundDeviceRole,
      (next.recordPhoneCalls ?? current.recordPhoneCalls) ? 1 : 0,
      nextAllowBluetoothListenIn ? 1 : 0,
      new Date().toISOString(),
      expectedRevision,
    );
  if (updated.changes !== 1) {
    throw Object.assign(new Error("Phone line settings revision changed concurrently"), {
      code: "revision_conflict",
    });
  }
  return {
    ...next,
    askOwnerPassphrase: nextAskOwnerPassphrase,
    audioBackend: nextAudioBackend,
    fullLineDeviceId: nextFullLineDeviceId,
    outboundCompanionDeviceId: nextOutboundCompanionDeviceId,
    defaultOutboundDeviceRole: nextDefaultOutboundDeviceRole,
    recordPhoneCalls: next.recordPhoneCalls ?? current.recordPhoneCalls ?? false,
    allowBluetoothListenIn: nextAllowBluetoothListenIn,
    ownerPhoneNumbers: dedupedNumbers,
    revision: expectedRevision + 1,
  };
}

/**
 * Compensating rollback used if persisting the encrypted passphrase fails after SQLite was updated.
 * Only rolls back if the singleton row is still at `committedRevision`, and keeps `revision`
 * strictly monotonic (`revision + 1`) so an observed transient revision is never recycled.
 */
export function restorePhoneLineSettings(
  database: Database,
  committedRevision: number,
  previous: PhoneLineSettingsRecord,
): boolean {
  const restored = database
    .query(
      `UPDATE phone_line_settings
       SET inbound_persona_id = ?,
           inbound_voice = ?,
           outbound_persona_id = ?,
           outbound_voice = ?,
           marta_surname = ?,
           kate_surname = ?,
           owner_phone_numbers_json = ?,
           owner_number_test_bypass = ?,
           verify_owner_number = ?,
           pa_calendar_name = ?,
           pa_calendar_id = ?,
           answer_ring_delay = ?,
           audio_backend = ?,
           full_line_device_id = ?,
           outbound_companion_device_id = ?,
           default_outbound_device_role = ?,
           record_phone_calls = ?,
           allow_bluetooth_listen_in = ?,
           revision = revision + 1,
           updated_at = ?
       WHERE singleton = 1 AND revision = ?`,
    )
    .run(
      previous.inboundPersonaId,
      previous.inboundVoice,
      previous.outboundPersonaId,
      previous.outboundVoice,
      previous.martaSurname,
      previous.kateSurname,
      JSON.stringify(previous.ownerPhoneNumbers),
      previous.ownerNumberTestBypass ? 1 : 0,
      previous.askOwnerPassphrase ? 1 : 0,
      previous.paCalendarName,
      previous.paCalendarId,
      previous.answerRingDelay,
      previous.audioBackend ?? DEFAULT_PHONE_LINE_SETTINGS.audioBackend,
      previous.fullLineDeviceId ?? DEFAULT_PHONE_LINE_SETTINGS.fullLineDeviceId,
      previous.outboundCompanionDeviceId ?? DEFAULT_PHONE_LINE_SETTINGS.outboundCompanionDeviceId,
      previous.defaultOutboundDeviceRole ?? DEFAULT_PHONE_LINE_SETTINGS.defaultOutboundDeviceRole,
      previous.recordPhoneCalls ? 1 : 0,
      (previous.allowBluetoothListenIn ?? DEFAULT_PHONE_LINE_SETTINGS.allowBluetoothListenIn)
        ? 1
        : 0,
      new Date().toISOString(),
      committedRevision,
    );
  return restored.changes === 1;
}
