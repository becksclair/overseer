import type {
  AndroidEnrollmentExchange,
  MainPhoneChoice,
  PhoneLineSettings,
} from "@overseer/protocol";
import type { Ledger } from "./ledger.ts";
import type { PhoneLineSettingsRecord } from "./phone-line-settings.ts";

type Routing = NonNullable<PhoneLineSettings["routing"]>;

function phones(ledger: Ledger) {
  return ledger.database
    .query<
      { deviceId: string; displayName: string; canCall: number | null; pending: number | null },
      []
    >(`
      SELECT device_id AS deviceId, display_name AS displayName, can_call AS canCall, pending
      FROM android_devices LEFT JOIN phone_pairings USING (device_id)
      WHERE status = 'active' AND (can_call IS NULL OR can_call = 1)
      ORDER BY created_at DESC, device_id
    `)
    .all();
}

export function pairingRouting(
  ledger: Ledger,
  settings: PhoneLineSettingsRecord,
  environmentFullLineDeviceId: string | null,
  caller?: string,
): Routing | undefined {
  const active = phones(ledger);
  const pending = active.some(
    (phone) => phone.pending && (caller === undefined || phone.deviceId === caller),
  );
  const unavailable = [
    settings.fullLineDeviceId,
    settings.outboundCompanionDeviceId,
    environmentFullLineDeviceId,
  ].filter((id): id is string => !!id && !active.some((phone) => phone.deviceId === id));
  if (!pending && !unavailable.length && !environmentFullLineDeviceId) return;
  return {
    environmentFullLineDeviceId,
    unavailable,
    choices: pending
      ? active.map(({ deviceId, displayName, canCall }) => ({
          deviceId,
          displayName,
          verified: canCall === 1,
        }))
      : [],
  };
}

export function clearPhoneChoice(ledger: Ledger) {
  ledger.database.run("UPDATE phone_pairings SET pending = 0 WHERE pending = 1");
}

export function chooseMainPhone(
  ledger: Ledger,
  choice: MainPhoneChoice,
  environmentId: string | null,
  caller?: string,
) {
  return ledger.database
    .transaction(() => {
      const previous = ledger.phoneLineSettings();
      const routing = pairingRouting(ledger, previous, environmentId, caller);
      if (!routing?.choices.some((phone) => phone.deviceId === choice.deviceId)) return;
      const fullLine = choice.deviceId === (previous.fullLineDeviceId ?? environmentId);
      const saved = ledger.setPhoneLineSettings(choice.expectedRevision, {
        ...previous,
        outboundCompanionDeviceId: fullLine ? previous.outboundCompanionDeviceId : choice.deviceId,
        defaultOutboundDeviceRole: fullLine ? "full_line" : "outbound_companion",
      });
      clearPhoneChoice(ledger);
      return { previous, saved };
    })
    .immediate();
}

export function pairPhone(
  ledger: Ledger,
  { deviceId, canCall, phoneKey }: AndroidEnrollmentExchange,
  environmentId: string | null,
  now: number,
) {
  const db = ledger.database;
  const previous =
    canCall && phoneKey
      ? db
          .query<{ device_id: string; pending: number }, [string]>(`
            SELECT device_id, pending FROM phone_pairings JOIN android_devices USING (device_id)
            WHERE phone_key = ? AND status = 'active' AND can_call = 1
          `)
          .get(phoneKey)
      : null;
  db.query("INSERT INTO phone_pairings(device_id, phone_key, can_call) VALUES (?, ?, ?)").run(
    deviceId,
    canCall ? (phoneKey ?? null) : null,
    canCall ? 1 : 0,
  );
  if (!canCall) return;
  const settings = ledger.phoneLineSettings();
  const fullLine = settings.fullLineDeviceId ?? environmentId;
  const companion = settings.outboundCompanionDeviceId;
  if (previous) {
    const old = previous.device_id;
    db.query("UPDATE sessions SET android_device_id = ? WHERE android_device_id = ?").run(
      deviceId,
      old,
    );
    ledger.revokeAndroidDevice(old, now);
    if (previous.pending)
      db.query("UPDATE phone_pairings SET pending = 1 WHERE device_id = ?").run(deviceId);
    if (old === fullLine || old === companion)
      ledger.setPhoneLineSettings(settings.revision, {
        ...settings,
        fullLineDeviceId: old === fullLine ? deviceId : settings.fullLineDeviceId,
        outboundCompanionDeviceId: old === companion ? deviceId : companion,
      });
    return old;
  }
  clearPhoneChoice(ledger);
  if (
    !companion &&
    fullLine !== deviceId &&
    settings.defaultOutboundDeviceRole !== "full_line" &&
    phones(ledger).length === 1
  ) {
    ledger.setPhoneLineSettings(settings.revision, {
      ...settings,
      outboundCompanionDeviceId: deviceId,
      defaultOutboundDeviceRole: "outbound_companion",
    });
  } else {
    db.query("UPDATE phone_pairings SET pending = 1 WHERE device_id = ?").run(deviceId);
  }
}
