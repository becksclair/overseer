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
export type PhoneLineSettingsRecord = Omit<PhoneLineSettings, "hasOwnerPassphrase">;
export type PhoneLineSettingsWrite = Omit<PhoneLineSettingsRecord, "revision" | "audioBackend"> & {
  audioBackend?: PhoneLineSettingsRecord["audioBackend"];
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
  pa_calendar_name: string;
  pa_calendar_id: string | null;
  answer_ring_delay: number;
  audio_backend: string;
  revision: number;
};

export function migratePhoneLineSettings(database: Database): void {
  database.exec(`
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
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
  const existingColumns = database
    .query<{ name: string }, []>(`PRAGMA table_info(phone_line_settings)`)
    .all();
  if (!existingColumns.some((column) => column.name === "audio_backend")) {
    database.exec(
      `ALTER TABLE phone_line_settings ADD COLUMN audio_backend TEXT NOT NULL DEFAULT 'auto' CHECK (audio_backend IN ('auto', 'native', 'vocalis'))`,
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
        revision,
        updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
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
        pa_calendar_name,
        pa_calendar_id,
        answer_ring_delay,
        audio_backend,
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
    paCalendarName: row.pa_calendar_name,
    paCalendarId: row.pa_calendar_id,
    answerRingDelay: row.answer_ring_delay,
    audioBackend: row.audio_backend,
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
  const nextAudioBackend = next.audioBackend ?? current.audioBackend;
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
           pa_calendar_name = ?,
           pa_calendar_id = ?,
           answer_ring_delay = ?,
           audio_backend = ?,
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
      next.paCalendarName,
      next.paCalendarId,
      next.answerRingDelay,
      nextAudioBackend,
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
    audioBackend: nextAudioBackend,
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
           pa_calendar_name = ?,
           pa_calendar_id = ?,
           answer_ring_delay = ?,
           audio_backend = ?,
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
      previous.paCalendarName,
      previous.paCalendarId,
      previous.answerRingDelay,
      previous.audioBackend ?? DEFAULT_PHONE_LINE_SETTINGS.audioBackend,
      new Date().toISOString(),
      committedRevision,
    );
  return restored.changes === 1;
}
