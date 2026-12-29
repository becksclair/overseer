import type { OperatorToolBinding } from "@overseer/operator-contract";
import { phoneAccessSchema, type PhoneAccess } from "@overseer/protocol";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { untilAborted } from "./live-context-briefing.ts";

const time = z.iso.datetime();
const row = {
  /** The row on the phone. With its time, it stays the same however often the text is sent here. */
  id: z.int().nonnegative(),
  at: time,
  /** A number, or the name that a business sends under. Empty when the phone does not know. */
  address: z.string(),
  /** Whom the owner's contacts have that number saved as. */
  name: z.string().optional(),
  text: z.string(),
  /** The number and the SIM that the text came to, as far as the phone knows them. */
  number: z.string().optional(),
  sim: z.string().optional(),
};
export const textsUpdate = z.strictObject({
  revision: z.int().positive(),
  state: phoneAccessSchema,
  /** Whether the app may read contacts, and with them the names beside numbers. */
  names: z.boolean(),
  /** Every text received from then on is sent here. */
  since: time.optional(),
  texts: z.array(z.strictObject(row)),
});
export const textsAnswer = z.strictObject({
  id: z.uuid(),
  texts: z.array(z.strictObject({ ...row, sent: z.literal(true).optional() })),
  more: z.boolean(),
});
type Row = z.infer<typeof textsAnswer>["texts"][number];
type Phone = {
  id: string;
  displayName: string;
  state: PhoneAccess;
  names: number;
  since: string | null;
  token: string | null;
};
/** Newest first. Two texts can have the same time, so a place in that order needs all three. */
type Place = { at: string; device: string; id: number };
/** What a phone is asked for. `beforeId` settles texts from the very time of `before`. */
type Query = {
  id: string;
  from?: string;
  after?: string;
  before?: string;
  beforeId?: number;
};
type Asked = { device: string; query: Query; answer: (rows?: Page) => void };
type Page = { texts: Row[]; more: boolean };
/** Looks at texts that have just come in. */
type Waiting = (rows: readonly Row[]) => void;
export type PhoneTextsPush = (token: string) => Promise<void>;

/** As long as a page of any connected app. Texts are never cut, and the rest is on the next page. */
const PAGE_CHARS = 16_384;
const NEWEST_ID = Number.MAX_SAFE_INTEGER;

const place = z
  .string()
  .transform((value) => value.split("|"))
  .pipe(z.tuple([time, z.uuid(), z.string().regex(/^\d{1,16}$/u)]))
  .transform(([at, device, id]): Place => ({ at, device, id: Number(id) }));
const written = ({ at, device, id }: Place) => [at, device, id].join("|");
const NO_PHONE = "00000000-0000-0000-0000-000000000000";
/** How the owner speaks, for the model to reason with. */
export const WHAT_TEXTS_ARE =
  "By a text the owner means an SMS or a WhatsApp message, more often WhatsApp. Whether somebody texted them is known once both were looked at, and an answer says in which it was. What could not be read is unknown, not empty. One person can have another name in WhatsApp than in the contacts, and the number joins them. Overseer can read SMS but not send any.";
const inputSchema = z.strictObject({
  from: z.string().trim().min(1).optional(),
  after: z.iso.datetime({ offset: true }).optional(),
  before: z.iso.datetime({ offset: true }).optional(),
  askPhone: z.boolean().optional(),
  wait: z.string().optional(),
  next: z.string().optional(),
});
export const phoneTextsTool = {
  name: "read_phone_texts",
  description:
    "Read the owner's SMS, newest first, with the phone and number each came to. " +
    `${WHAT_TEXTS_ARE} ` +
    "New texts arrive here by themselves. For one that is on its way, such as a code, " +
    "pass newest of your last answer as wait. That answers as soon as a later one that fits is here, or after 30 seconds. " +
    "By default this answers at once from the texts received since receivedSince of each phone. " +
    "askPhone: true reads the phones themselves, which takes some seconds and adds earlier texts and those the owner sent. " +
    "from is a number or a name: the sender's, or the one in the owner's contacts. after and before are times with an offset. " +
    "Pass next for the following page with the rest unchanged. " +
    "phones says why a phone's texts or contact names are missing. RCS chats and picture messages are not included.",
  inputSchema,
  validateRawArguments: true,
} as const;

const WHY: Record<Exclude<PhoneAccess, "on">, string> = {
  off: "Reading texts is off in Overseer's settings on this phone.",
  notAllowed:
    "Android has not allowed Overseer to read texts on this phone. The owner can allow it in Overseer's settings there.",
};
const NOT_REACHED = "The phone could not be reached. Only what it sent here before is shown.";
const NO_NAMES =
  "Overseer cannot read the contacts of this phone, so the names saved there are unknown.";

export const folded = (value: string) =>
  value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Without what only says how a number is dialled from somewhere. */
const digits = (value: string) => value.replace(/\D/gu, "").replace(/^0+/u, "");
/** Shorter ones are the numbers of services, which are complete as they are. */
const LOCAL_DIGITS = 7;
export function isSameNumber(one: string, other: string) {
  const [a, b] = [digits(one), digits(other)];
  if (!a || !b) return false;
  return (
    a === b || (Math.min(a.length, b.length) >= LOCAL_DIGITS && (a.endsWith(b) || b.endsWith(a)))
  );
}

/** The phone looks for the same, in `PhoneTexts.matches`. */
export function isFrom(wanted: string, { address, name = "" }: Pick<Row, "address" | "name">) {
  if (/\p{L}/u.test(wanted)) {
    const words = folded(wanted).split(/\s+/u);
    return [address, name].some((value) => words.every((word) => folded(value).includes(word)));
  }
  return !/\p{L}/u.test(address) && isSameNumber(wanted, address);
}

const newestFirst = (a: Place, b: Place) =>
  Date.parse(b.at) - Date.parse(a.at) ||
  (a.device === b.device ? b.id - a.id : a.device < b.device ? 1 : -1);

/** As many whole items as fit on a page, and always the first. */
export function* fitting<T>(rows: Iterable<T>): Generator<T, boolean> {
  let room = PAGE_CHARS;
  for (const item of rows) {
    const size = JSON.stringify(item).length;
    if (size > room && room < PAGE_CHARS) return true;
    room -= size;
    yield item;
  }
  return false;
}

/** What goes with the texts of a phone, `answered` if it was asked. */
function stateOf({ displayName: name, state, since, names }: Phone, answered?: boolean) {
  if (state !== "on") return { name, texts: "unavailable", why: WHY[state] };
  return {
    name,
    ...(since && { receivedSince: since }),
    ...(!names && { contactNames: NO_NAMES }),
    ...(answered !== undefined && { answered }),
    ...(answered === false && { why: NOT_REACHED }),
  };
}

/** Runs once. Later versions only add to it. */
export function migratePhoneTexts(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS phone_text_access (
      device_id TEXT PRIMARY KEY REFERENCES android_devices(device_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('on', 'off', 'notAllowed')),
      names INTEGER NOT NULL,
      since TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS phone_texts (
      device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      id INTEGER NOT NULL,
      address TEXT NOT NULL,
      name TEXT,
      text TEXT NOT NULL,
      number TEXT,
      sim TEXT,
      PRIMARY KEY (at, device_id, id)
    ) STRICT, WITHOUT ROWID;
  `);
}

/** A phone that is no longer paired leaves nothing here. */
export function forgetPhoneTexts(database: Database, deviceId: string) {
  database.query("DELETE FROM phone_texts WHERE device_id = ?").run(deviceId);
  database.query("DELETE FROM phone_text_access WHERE device_id = ?").run(deviceId);
}

/** What each phone lets the assistant read. A phone that never said so has an app from before. */
export const phoneAccess = (database: Database) =>
  new Map(
    database
      .query<{ id: string; texts: PhoneAccess | null; contacts: PhoneAccess | null }, []>(`
        SELECT d.device_id AS id, t.state AS texts, c.state AS contacts FROM android_devices d
        LEFT JOIN phone_text_access t USING(device_id) LEFT JOIN phone_contacts c USING(device_id)
      `)
      .all()
      .map(({ id, texts, contacts }) => [
        id,
        { ...(texts && { texts }), ...(contacts && { contacts }) },
      ]),
  );

/**
 * The texts that each paired phone received since the owner turned this on. A phone sends them as
 * they arrive, and can be asked for others. Only the authenticated device route adds any.
 */
export class PhoneTexts {
  readonly #asked = new Map<string, Asked>();
  readonly #waiting = new Set<Waiting>();
  constructor(
    private readonly database: Database,
    private readonly push?: PhoneTextsPush,
    private readonly deadline = () => AbortSignal.timeout(15_000),
    /** How long a read stays open for a text that is on its way. */
    private readonly patience = () => AbortSignal.timeout(30_000),
  ) {}

  /** Returns what the phone is being asked for, or nothing if it is not paired. */
  accept(device: string, update: z.infer<typeof textsUpdate>): Query[] | undefined {
    const { revision, state, names, since, texts } = update;
    const added: Row[] = [];
    const asked = this.database.transaction(() => {
      const { changes } = this.database
        .query(`
          INSERT INTO phone_text_access(device_id, revision, state, names, since)
          SELECT device_id, ?, ?, ?, ? FROM android_devices WHERE device_id = ? AND status = 'active'
          ON CONFLICT(device_id) DO UPDATE SET revision = excluded.revision, state = excluded.state,
            names = excluded.names, since = excluded.since
          WHERE excluded.revision > phone_text_access.revision
        `)
        .run(revision, state, Number(names), since ?? null, device);
      const phone = this.#phones().find(({ id }) => id === device);
      if (!phone) return;

      if (changes && state !== "on")
        this.database.query("DELETE FROM phone_texts WHERE device_id = ?").run(device);
      // An upload from before the owner turned this off can still come in. It brings nothing back.
      if (phone.state !== "on") return [];
      const add = this.database.query(`
        INSERT INTO phone_texts(device_id, at, id, address, name, text, number, sim)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `);
      for (const item of texts) {
        const { id, at, address, name, text, number, sim } = item;
        const { changes: isNew } = add.run(
          device,
          Date.parse(at),
          id,
          address,
          name ?? null,
          text,
          number ?? null,
          sim ?? null,
        );
        if (isNew) added.push(item);
      }
      return [...this.#asked.values()].flatMap((open) =>
        open.device === device ? [open.query] : [],
      );
    })();
    if (added.length) for (const look of this.#waiting) look(added);
    return asked;
  }

  answer(device: string, { id, texts, more }: z.infer<typeof textsAnswer>) {
    const asked = this.#asked.get(id);
    if (asked?.device === device) asked.answer({ texts, more });
  }

  #phones() {
    return this.database
      .query<Phone, []>(`
        SELECT d.device_id AS id, d.display_name AS displayName, a.state, a.names, a.since, t.token
        FROM phone_text_access a JOIN android_devices d USING(device_id)
        LEFT JOIN android_handoff_tokens t USING(device_id)
        WHERE d.status = 'active' ORDER BY d.created_at, d.device_id
      `)
      .all();
  }

  #received(device: string, { from, after, before, beforeId = 0 }: Omit<Query, "id">): Page {
    const rows = this.database
      .query<Omit<Row, "at" | "sent"> & { at: number }, [string, number, number, number, number]>(`
        SELECT id, at, address, name, text, number, sim FROM phone_texts
        WHERE device_id = ? AND at >= ? AND (at < ? OR (at = ? AND id < ?))
        ORDER BY at DESC, id DESC
      `)
      .iterate(
        device,
        after ? Date.parse(after) : 0,
        before ? Date.parse(before) : NEWEST_ID,
        before ? Date.parse(before) : NEWEST_ID,
        beforeId,
      );
    const wanted = function* () {
      for (const { at, name, number, sim, ...rest } of rows) {
        const item: Row = {
          ...rest,
          at: new Date(at).toISOString(),
          ...(name && { name }),
          ...(number && { number }),
          ...(sim && { sim }),
        };
        if (!from || isFrom(from, item)) yield item;
      }
    };
    const page = fitting(wanted());
    const texts: Row[] = [];
    for (;;) {
      const { done, value } = page.next();
      if (done) return { texts, more: value };
      texts.push(value);
    }
  }

  /** The newest text that is here, as a place that a later read can start waiting from. */
  #newest(): Place {
    const last = this.database
      .query<{ at: number; device: string; id: number }, []>(
        "SELECT at, device_id AS device, id FROM phone_texts ORDER BY at DESC, device_id DESC, id DESC LIMIT 1",
      )
      .get();
    return {
      at: new Date(last?.at ?? 0).toISOString(),
      device: last?.device ?? NO_PHONE,
      id: last?.id ?? 0,
    };
  }

  /** Until a text later than that place is here that fits, or for as long as `patience` lasts. */
  async #arrival(
    { from, after, before }: z.infer<typeof inputSchema>,
    seen: Place,
    signal?: AbortSignal,
  ) {
    const phones = this.#phones().filter(({ state }) => state === "on");
    const since = [seen.at, ...(after ? [new Date(after).toISOString()] : [])].toSorted().at(-1)!;
    const isHere = ({ id: device }: Phone) =>
      this.#received(device, {
        after: since,
        ...(from && { from }),
        ...(before && { before }),
      }).texts.some(({ at, id }) => newestFirst({ at, device, id }, seen) < 0);
    if (!phones.length || phones.some(isHere)) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    // One that comes in now is new, also if its phone was offline and it was sent earlier.
    const look: Waiting = (rows) => {
      const inTime = rows.filter(
        ({ at }) =>
          (!after || Date.parse(at) >= Date.parse(after)) &&
          (!before || Date.parse(at) < Date.parse(before)),
      );
      if (inTime.some((item) => !from || isFrom(from, item))) resolve();
    };
    this.#waiting.add(look);
    this.patience().addEventListener("abort", () => resolve(), { once: true });
    try {
      await (signal ? untilAborted(promise, signal) : promise);
    } finally {
      this.#waiting.delete(look);
    }
  }

  /** What the phone itself answers. Nothing if it cannot be reached. */
  async #ask({ id: device, token }: Phone, query: Omit<Query, "id">, signal?: AbortSignal) {
    if (!this.push || !token) return;
    const id = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<Page | undefined>();
    this.#asked.set(id, { device, query: { id, ...query }, answer: resolve });
    this.deadline().addEventListener("abort", () => resolve(undefined), { once: true });
    try {
      void this.push(token).catch(() => resolve(undefined));
      return await (signal ? untilAborted(promise, signal) : promise);
    } finally {
      this.#asked.delete(id);
    }
  }

  /** The next texts of one phone: its own answer if it was asked and gave one. */
  async #page(
    phone: Phone,
    { from, after, before, askPhone }: z.infer<typeof inputSchema>,
    start: Place | undefined,
    signal?: AbortSignal,
  ) {
    if (phone.state !== "on") return { phone, texts: [], more: false, answered: false };
    const query = {
      ...(from && { from }),
      ...(after && { after: new Date(after).toISOString() }),
      ...(before && { before: new Date(before).toISOString() }),
      ...(start && {
        before: start.at,
        // Within one time, the phones come in the order of their IDs.
        beforeId: phone.id === start.device ? start.id : phone.id < start.device ? NEWEST_ID : 0,
      }),
    };
    const answer = askPhone ? await this.#ask(phone, query, signal) : undefined;
    return { phone, ...(answer ?? this.#received(phone.id, query)), answered: !!answer };
  }

  async #read(input: z.infer<typeof inputSchema>, signal?: AbortSignal) {
    if (input.wait !== undefined) await this.#arrival(input, place.parse(input.wait), signal);
    const start = input.next === undefined ? undefined : place.parse(input.next);
    const phones = this.#phones();
    // Taken first, so that a text that comes in meanwhile counts as later.
    const newest = written(this.#newest());
    const pages = await Promise.all(phones.map((phone) => this.#page(phone, input, start, signal)));

    const found = pages
      .flatMap(({ phone, texts }) =>
        texts.map((text) => Object.assign({}, text, { device: phone.id, phone })),
      )
      .toSorted(newestFirst);
    // A phone that has more may have some between its last one and the older ones of another phone.
    const known = pages.flatMap(({ phone, texts, more }) => {
      const last = texts.at(-1);
      return more && last ? [{ ...last, device: phone.id }] : [];
    });
    const sure = found.filter((text) => known.every((last) => newestFirst(text, last) <= 0));
    const shown = [...fitting(sure)];
    const last = shown.at(-1);
    return {
      texts: shown.map(({ at, address, name, text, sent, number, sim, phone }) => ({
        at,
        [sent ? "to" : "from"]: address || "unknown",
        ...(name && { name }),
        text,
        phone: { name: phone.displayName, ...(number && { number }), ...(sim && { sim }) },
      })),
      ...(last &&
        (shown.length < found.length || known.length > 0) && {
          next: written(last),
        }),
      newest,
      phones: pages.map(({ phone, answered }) =>
        stateOf(phone, input.askPhone ? answered : undefined),
      ),
    };
  }

  /** One reader for any conversation that may see the owner's messages. */
  bind(isCurrent: () => boolean = () => true): OperatorToolBinding {
    return {
      tools: this.#phones().length ? [phoneTextsTool] : [],
      invoke: async (name, args, { signal }) => {
        const over = { kind: "denied", reason: "This read has ended." } as const;
        const input = inputSchema.safeParse(args);
        if (
          name !== phoneTextsTool.name ||
          !input.success ||
          [input.data.next, input.data.wait].some(
            (value) => value !== undefined && !place.safeParse(value).success,
          )
        )
          return { kind: "denied", reason: "Invalid read of texts." };
        if (signal?.aborted || !isCurrent()) return over;
        try {
          const data = await this.#read(input.data, signal);
          if (signal?.aborted || !isCurrent()) return over;
          return {
            kind: "untrusted",
            source: "phone_texts",
            sourceLabels: [{ kind: "texts" }],
            data,
          };
        } catch (error) {
          if (!signal?.aborted) throw error;
          return over;
        }
      },
    };
  }
}
