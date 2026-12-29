import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { untilAborted } from "./live-context-briefing.ts";
import { deviceCalendar } from "./device-calendar.ts";

const common = {
  revision: z.int().positive(),
  canRefresh: z.boolean(),
};
const observedAt = z.iso.datetime();
const location = z.strictObject({
  observedAt,
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyMeters: z.number().nonnegative().optional(),
});
const calendar = z.strictObject({
  observedAt,
  timeZone: z.string().min(1),
  events: deviceCalendar.shape.events,
});
// null withdraws access. An absent observation means a failed fix or calendar query.
export const phoneUpdate = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("calendar"), reading: calendar.nullish() }),
  z.strictObject({
    ...common,
    kind: z.literal("location"),
    reading: location.nullish(),
    requested: z.boolean().optional(),
  }),
]);
type Update = z.infer<typeof phoneUpdate>;
type Kind = Update["kind"];
export type PhoneRefresh = (token: string, kind: Kind) => Promise<void>;
type Device = {
  id: string;
  token: string | null;
  displayName: string;
  reading: string | null;
  canRefresh: number;
};

const freshness =
  "If lastKnown, say how old it is (if the phone clock is ahead, age is unknown). A later change may be missing.";
const tool = (kind: Kind, description: string) => ({
  name: `read_phone_${kind}`,
  description: description + " " + freshness,
  inputSchema: z.strictObject({}),
  validateRawArguments: true as const,
});
export const phoneTools = {
  calendar: tool(
    "calendar",
    "Read the owner's shared phone calendars, including responses and availability, from two days before observedAt to three days after in the phone's time zone. It says nothing about any other date, so never take one as free from it. For another date read the owner's connected calendar app, if there is one.",
  ),
  location: tool(
    "location",
    "Get the owner's phone location, including observation time and accuracy when known. Use its coordinates as the center for nearby places.",
  ),
};
export const phoneReadNames = new Set(Object.values(phoneTools).map((entry) => entry.name));
const key = (id: string, kind: Kind) => `${kind}:${id}`;
const recent = (age: number) => age >= 0 && age < 60_000;

/** One copy per source per paired device. Only the authenticated device route can update it. */
export class PhoneReadings {
  readonly #pending = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  constructor(
    private readonly database: Database,
    private readonly isOwnerPhone: (id: string) => boolean,
    private readonly push?: PhoneRefresh,
    private readonly now = Date.now,
    private readonly deadline = () => AbortSignal.timeout(5_000),
  ) {}

  accept(id: string, update: Update) {
    const { kind, revision, reading, canRefresh } = update;
    // A device moved to the phone line can still withdraw its own old copy.
    if (reading !== null && !this.isOwnerPhone(id)) return false;
    const updated = this.database
      .query(`
      INSERT INTO phone_readings(device_id, kind, revision, reading, can_refresh)
      SELECT device_id, ?, ?, ?, ? FROM android_devices WHERE device_id = ? AND status = 'active'
      ON CONFLICT(device_id, kind) DO UPDATE SET revision=excluded.revision,
        can_refresh=excluded.can_refresh,
        reading=CASE WHEN ? THEN phone_readings.reading ELSE excluded.reading END
      WHERE excluded.revision > phone_readings.revision
    `)
      .run(
        kind,
        revision,
        reading ? JSON.stringify(reading) : null,
        canRefresh && reading !== null ? 1 : 0,
        id,
        reading === undefined ? 1 : 0,
      );
    // A resume can upload an old fix while the requested sample is still being taken.
    if (
      updated.changes &&
      (update.kind === "calendar" ||
        update.requested ||
        !canRefresh ||
        reading === null ||
        (reading && recent(this.now() - Date.parse(reading.observedAt))))
    )
      this.#pending.get(key(id, kind))?.resolve();
    return true;
  }

  #phones(kind: Kind) {
    return this.database
      .query<Device, [Kind]>(`
      SELECT d.device_id AS id, d.display_name AS displayName, t.token, r.reading, r.can_refresh AS canRefresh
      FROM phone_readings r JOIN android_devices d USING(device_id)
      LEFT JOIN android_handoff_tokens t USING(device_id)
      WHERE d.status = 'active' AND r.kind = ? AND (r.reading IS NOT NULL OR r.can_refresh)
      ORDER BY julianday(json_extract(r.reading, '$.observedAt')) DESC, d.device_id
    `)
      .all(kind)
      .filter(({ id }) => this.isOwnerPhone(id));
  }

  #refresh(kind: Kind, { id, token, reading, canRefresh }: Device) {
    if (
      !this.push ||
      !token ||
      !canRefresh ||
      (reading && recent(this.now() - Date.parse(JSON.parse(reading).observedAt)))
    )
      return;
    const name = key(id, kind);
    const pending = this.#pending.get(name);
    if (pending) return pending.promise;
    const answer = Promise.withResolvers<void>();
    this.#pending.set(name, answer);
    const timeout = this.deadline();
    timeout.addEventListener("abort", () => answer.resolve(), { once: true });
    void this.push(token, kind).catch(() => answer.resolve());
    return answer.promise.finally(() => this.#pending.delete(name));
  }

  /** Refresh the same paired phones as a location read. A stale fix cannot answer "near me". */
  async currentLocation() {
    await Promise.all(this.#phones("location").map((phone) => this.#refresh("location", phone)));
    const reading = this.#phones("location")[0]?.reading;
    if (!reading) return;
    const { latitude, longitude, observedAt: at } = location.parse(JSON.parse(reading));
    if (recent(this.now() - Date.parse(at))) return { latitude, longitude };
  }

  bind(): OperatorToolBinding {
    // Do not load calendar payloads or push tokens just to list the available tools.
    const kinds = [
      ...new Set(
        this.database
          .query<{ id: string; kind: Kind }, []>(`
        SELECT device_id AS id, kind FROM phone_readings JOIN android_devices USING(device_id)
        WHERE status = 'active' AND (reading IS NOT NULL OR can_refresh)
      `)
          .all()
          .filter(({ id }) => this.isOwnerPhone(id))
          .map(({ kind }) => kind),
      ),
    ];
    return {
      tools: kinds.map((kind) => phoneTools[kind]),
      invoke: async (name, args, { signal }) => {
        const kind = kinds.find((source) => phoneTools[source].name === name);
        if (!kind || !phoneTools[kind].inputSchema.safeParse(args).success || signal?.aborted)
          return { kind: "denied", reason: "Invalid phone read." };
        const refresh = Promise.all(this.#phones(kind).map((phone) => this.#refresh(kind, phone)));
        if (signal) {
          try {
            await untilAborted(refresh, signal);
          } catch (error) {
            if (!signal.aborted) throw error;
            return { kind: "denied", reason: "The phone read ended." };
          }
        } else await refresh;
        // A revocation or a change of phone-line role during the wait takes effect here too.
        const readings = this.#phones(kind).flatMap(({ reading, displayName }) => {
          if (!reading) return [];
          const value = JSON.parse(reading);
          const age = this.now() - Date.parse(value.observedAt);
          return [
            {
              ...value,
              device: displayName,
              ageSeconds: age < 0 ? null : Math.floor(age / 1000),
              lastKnown: !recent(age),
            },
          ];
        });
        if (!readings.length)
          return {
            kind: "unavailable",
            reason: "No shared phone observation is available. The answer is unknown.",
          };
        return {
          kind: "untrusted",
          source: `phone_${kind}`,
          sourceLabels:
            kind === "calendar"
              ? [{ kind }]
              : [{ kind }, { kind: "connector", ref: "phone_location" }],
          data: { readings },
        };
      },
    };
  }
}
