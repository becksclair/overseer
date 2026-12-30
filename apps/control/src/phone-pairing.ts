import type {
  AndroidEnrollmentExchange,
  MainPhoneChoice,
  PhoneLineSettings,
  PhonesForCallsUpdate,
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

/** Whether the owner has this phone paired. One that they removed keeps its place in the settings. */
export const isPaired = (ledger: Ledger, deviceId: string) =>
  ledger
    .androidDevices()
    .some((device) => device.deviceId === deviceId && device.status === "active");

/** Unlike a tablet. A phone that has not said either is taken for one that can. */
export const canPlaceCalls = (ledger: Ledger, deviceId: string) =>
  phones(ledger).some((phone) => phone.deviceId === deviceId);

export function pairingRouting(
  ledger: Ledger,
  settings: PhoneLineSettingsRecord,
  environmentFullLineDeviceId: string | null,
  caller?: string,
  resolvedDeviceId?: string,
): Routing | undefined {
  const active = phones(ledger);
  const pending = active.find(
    (phone) =>
      phone.pending &&
      phone.deviceId !== resolvedDeviceId &&
      (caller === undefined || phone.deviceId === caller),
  );
  const unavailable = [
    settings.fullLineDeviceId,
    settings.outboundCompanionDeviceId,
    environmentFullLineDeviceId,
  ].filter((id): id is string => !!id && !active.some((phone) => phone.deviceId === id));
  if (!pending && !unavailable.length && !environmentFullLineDeviceId) return;
  // Only an administrator can explicitly replace a legacy full-line phone.
  const fullLine = settings.fullLineDeviceId ?? environmentFullLineDeviceId;
  const companion = settings.outboundCompanionDeviceId;
  const legacy = active.find(({ deviceId, canCall }) => {
    if (canCall !== null || deviceId !== (companion ?? fullLine)) return false;
    if (deviceId === fullLine) return caller === undefined;
    return deviceId !== environmentFullLineDeviceId;
  });
  return {
    pendingDeviceId: pending?.deviceId,
    replaceableDeviceId: pending ? legacy?.deviceId : undefined,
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

export function clearPhoneChoice(ledger: Ledger, deviceId: string | null = null) {
  ledger.database
    .query(
      "UPDATE phone_pairings SET pending = 0 WHERE pending = 1 AND (? IS NULL OR device_id = ?)",
    )
    .run(deviceId, deviceId);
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
      if (
        choice.replaceDeviceId &&
        (choice.replaceDeviceId !== routing.replaceableDeviceId ||
          choice.deviceId !== routing.pendingDeviceId)
      )
        return;
      const fullLine = previous.fullLineDeviceId ?? environmentId;
      const replacingLine = choice.replaceDeviceId === fullLine;
      const useLine = replacingLine || choice.deviceId === fullLine;
      const saved = ledger.setPhoneLineSettings(choice.expectedRevision, {
        ...previous,
        fullLineDeviceId: replacingLine ? choice.deviceId : previous.fullLineDeviceId,
        outboundCompanionDeviceId:
          !useLine || (replacingLine && previous.outboundCompanionDeviceId === fullLine)
            ? choice.deviceId
            : previous.outboundCompanionDeviceId,
        defaultOutboundDeviceRole: useLine ? "full_line" : "outbound_companion",
      });
      clearPhoneChoice(ledger);
      const replaced = choice.replaceDeviceId
        ? retirePhone(ledger, choice.replaceDeviceId, choice.deviceId, Date.now())
        : undefined;
      return { previous, saved, replaced };
    })
    .immediate();
}

/**
 * One phone offers itself for outgoing calls or stops doing so, and says which phone is the usual
 * one. It cannot give a role to another phone or change the phone line.
 */
export function choosePhoneForCalls(
  ledger: Ledger,
  deviceId: string,
  { expectedRevision, callsFromHere, usual }: PhonesForCallsUpdate,
  environmentId: string | null,
) {
  return ledger.database
    .transaction(() => {
      const previous = ledger.phoneLineSettings();
      const fullLine = previous.fullLineDeviceId ?? environmentId;
      const hasLine = !!fullLine && isPaired(ledger, fullLine);
      const isLine = deviceId === fullLine;
      let companion = previous.outboundCompanionDeviceId;
      let role = previous.defaultOutboundDeviceRole;

      if (callsFromHere) {
        if (!canPlaceCalls(ledger, deviceId)) return;
        if (!isLine) companion = deviceId;
        role = isLine ? "full_line" : "outbound_companion";
      } else if (callsFromHere === false && companion === deviceId) {
        companion = null;
        if (role === "outbound_companion") role = hasLine ? "full_line" : "auto";
      }
      if (usual) role = usual;
      if (usual === "full_line" && !hasLine) return;
      if (usual === "outbound_companion" && !(companion && isPaired(ledger, companion))) return;

      const saved = ledger.setPhoneLineSettings(expectedRevision, {
        ...previous,
        outboundCompanionDeviceId: companion,
        defaultOutboundDeviceRole: role,
      });
      if (callsFromHere) clearPhoneChoice(ledger, deviceId);
      return { previous, saved };
    })
    .immediate();
}

function retirePhone(ledger: Ledger, old: string, deviceId: string, now: number) {
  const db = ledger.database;
  // Requests and approval cards share a stable owner even across repeated device changes.
  db.query(`INSERT OR IGNORE INTO phone_work_owners(session_id, work_owner_id)
    SELECT session_id, android_device_id FROM sessions WHERE android_device_id = ?`).run(old);
  const sessionIds = db
    .query<{ session_id: string }, [string, string]>(
      "UPDATE sessions SET android_device_id = ? WHERE android_device_id = ? RETURNING session_id",
    )
    .all(deviceId, old)
    .map((row) => row.session_id);
  ledger.revokeAndroidDevice(old, now);
  return { deviceId: old, sessionIds };
}

export function resolveSolePendingPhone(
  ledger: Ledger,
  settings: PhoneLineSettingsRecord,
  environmentId: string | null,
) {
  const active = phones(ledger);
  const sole = active[0];
  if (
    active.length === 1 &&
    sole?.pending &&
    assignOnlyPhone(ledger, settings, environmentId, sole.deviceId)
  )
    clearPhoneChoice(ledger, sole.deviceId);
}

export function reportPhoneCapabilities(
  ledger: Ledger,
  deviceId: string,
  { canCall, phoneKey }: { canCall: boolean; phoneKey?: string },
  environmentId: string | null,
) {
  return ledger.database
    .transaction(() => {
      const previous = ledger.phoneLineSettings();
      const key = canCall ? (phoneKey ?? null) : null;
      const result = ledger.database
        .query(`
          INSERT INTO phone_pairings(device_id, can_call, phone_key)
          SELECT device_id, ?, ? FROM android_devices WHERE status = 'active' AND device_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM phone_pairings JOIN android_devices USING (device_id)
              WHERE phone_key = ? AND device_id <> ? AND status = 'active'
            )
          ON CONFLICT(device_id) DO UPDATE SET can_call = excluded.can_call,
            phone_key = COALESCE(phone_pairings.phone_key, excluded.phone_key)
          WHERE phone_pairings.phone_key IS NULL OR excluded.phone_key IS NULL
            OR phone_pairings.phone_key = excluded.phone_key
        `)
        .run(canCall ? 1 : 0, key, deviceId, key, deviceId);
      if (!result.changes) return;
      if (!canCall) resolveSolePendingPhone(ledger, previous, environmentId);
      return { previous, saved: ledger.phoneLineSettings() };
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
  const settings = ledger.phoneLineSettings();
  const fullLine = settings.fullLineDeviceId ?? environmentId;
  const companion = settings.outboundCompanionDeviceId;
  const previous =
    canCall && phoneKey
      ? db
          .query<
            { device_id: string; status: string; pending: number },
            [string, string | null, string | null]
          >(`
            SELECT device_id, status, pending FROM phone_pairings JOIN android_devices USING (device_id)
            WHERE phone_key = ? AND (status = 'active' OR device_id IN (?, ?))
            ORDER BY status = 'active' DESC, created_at DESC LIMIT 1
          `)
          .get(phoneKey, fullLine, companion)
      : null;
  db.query("INSERT INTO phone_pairings(device_id, phone_key, can_call) VALUES (?, ?, ?)").run(
    deviceId,
    canCall ? (phoneKey ?? null) : null,
    canCall ? 1 : 0,
  );
  if (!canCall) return;
  if (previous) {
    const old = previous.device_id;
    if (old === fullLine || old === companion)
      ledger.setPhoneLineSettings(settings.revision, {
        ...settings,
        fullLineDeviceId: old === fullLine ? deviceId : settings.fullLineDeviceId,
        outboundCompanionDeviceId: old === companion ? deviceId : companion,
      });
    if (previous.status === "revoked") return;
    if (previous.pending)
      db.query("UPDATE phone_pairings SET pending=1 WHERE device_id=?").run(deviceId);
    return retirePhone(ledger, old, deviceId, now);
  }
  clearPhoneChoice(ledger);
  if (phones(ledger).length !== 1 || !assignOnlyPhone(ledger, settings, environmentId, deviceId))
    db.query("UPDATE phone_pairings SET pending = 1 WHERE device_id = ?").run(deviceId);
}

function assignOnlyPhone(
  ledger: Ledger,
  settings: PhoneLineSettingsRecord,
  environmentId: string | null,
  deviceId: string,
) {
  const companion = settings.outboundCompanionDeviceId;
  if (
    (settings.fullLineDeviceId ?? environmentId) === deviceId ||
    settings.defaultOutboundDeviceRole === "full_line" ||
    (companion &&
      !ledger.database
        .query("SELECT 1 FROM android_devices WHERE device_id=? AND status='revoked'")
        .get(companion))
  )
    return false;
  ledger.setPhoneLineSettings(settings.revision, {
    ...settings,
    outboundCompanionDeviceId: deviceId,
    defaultOutboundDeviceRole: "outbound_companion",
  });
  return true;
}
