import type { OperatorToolBinding } from "@overseer/operator-contract";
import {
  phoneAccessSchema,
  type EnrolledAndroidDevice,
  type PhoneAccess,
} from "@overseer/protocol";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { untilAborted } from "./live-context-briefing.ts";
import { savedNames } from "./phone-contacts.ts";
import { fitting, hasWords, isSameNumber, UNCHANGED } from "./phone-records.ts";

const time = z.iso.datetime();
const row = {
  /** The row on the phone. With its time, it stays the same however often the text is sent here. */
  id: z.int().nonnegative(),
  at: time,
  /** A number, or the name that a business sends under. Empty when the phone does not know. */
  address: z.string(),
  text: z.string(),
  /** The number and the SIM that the text came to, as far as the phone knows them. */
  number: z.string().optional(),
  sim: z.string().optional(),
};
export const textsUpdate = z.strictObject({
  revision: z.int().positive(),
  state: phoneAccessSchema,
  /** Whether Android can keep a text with a code from the app for some hours. */
  codesHeldBack: z.boolean(),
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
  /** Nothing if it never said so. Its app is from before, or it has no SMS. */
  state: PhoneAccess | null;
  revision: number | null;
  heldBack: number | null;
  /** Whether its contacts are here, and with them the names saved for numbers. */
  contacts: number;
  since: string | null;
  token: string | null;
};
/** Newest first. Two texts can have the same time, so a place in that order needs all three. */
type Place = { at: string; device: string; id: number };
/**
 * What a phone is asked for. `numbers` are those saved under a name like `from`, and `beforeId`
 * settles texts from the very time of `before`.
 */
type Query = {
  id: string;
  from?: string;
  numbers?: string[];
  after?: string;
  before?: string;
  beforeId?: number;
};
type Asked = { device: string; query: Query; answer: (rows?: Page) => void };
type Page = { texts: Row[]; more: boolean };
export type PhoneTextsPush = (token: string) => Promise<void>;

const NEWEST_ID = Number.MAX_SAFE_INTEGER;

const place = z
  .string()
  .transform((value) => value.split("|"))
  .pipe(z.tuple([time, z.uuid(), z.string().regex(/^\d{1,16}$/u)]))
  .transform(([at, device, id]): Place => ({ at, device, id: Number(id) }));
/** A phone leaves out milliseconds that are zero, and one text has to have one place. */
const written = ({ at, device, id }: Place) => [new Date(at).toISOString(), device, id].join("|");
/** Texts are numbered as they come in. Their own times can be earlier than what is here. */
const arrival = z
  .string()
  .regex(/^arrival-\d{1,15}$/u)
  .transform((value) => Number(value.slice("arrival-".length)));
/** How the owner speaks, for the model to reason with. */
export const WHAT_TEXTS_ARE =
  "By a text the owner means an SMS or a WhatsApp message, more often WhatsApp. Whether somebody texted them is known once both were looked at, and an answer says in which it was. What could not be read is unknown, not empty. One person can have another name in WhatsApp than in the contacts, and the number joins them. Overseer can read SMS but not send any.";
const cursor = (schema: z.ZodType) => z.string().refine((value) => schema.safeParse(value).success);
const inputSchema = z.strictObject({
  from: z.string().trim().min(1).optional(),
  after: z.iso.datetime({ offset: true }).optional(),
  before: z.iso.datetime({ offset: true }).optional(),
  askPhone: z.boolean().optional(),
  wait: cursor(arrival).optional(),
  next: cursor(place).optional(),
});
type Input = z.infer<typeof inputSchema>;
export const phoneTextsTool = {
  name: "read_phone_texts",
  description:
    "Read the owner's SMS, newest first, with the phone and number each came to. " +
    `${WHAT_TEXTS_ARE} ` +
    "New texts arrive here by themselves. For one that is on its way, such as a code, " +
    "pass newest of your last answer as wait. That answers as soon as one from that sender has come in since, whatever its time, or after 30 seconds. " +
    "By default this answers at once from the texts received since receivedSince of each phone. " +
    "askPhone: true reads the phones themselves, which takes some seconds and adds earlier texts and those the owner sent. " +
    "from is a number or a name: the sender's, or the one in the owner's contacts. after and before are times with an offset. " +
    "Pass next for the following page with the rest unchanged. After a wait it can hold texts from between those shown. " +
    "phones says why a phone's texts or contact names are missing, and whether a code could be. RCS chats and picture messages are not included.",
  inputSchema,
  validateRawArguments: true,
} as const;

const WHY: Record<Exclude<PhoneAccess, "on">, string> = {
  off: "Reading texts is off in Overseer's settings on this phone.",
  notAllowed:
    "Android has not allowed Overseer to read texts on this phone. The owner can allow it in Overseer's settings there.",
};
const NOT_REACHED = "The phone could not be reached. Only what it sent here before is shown.";
const HELD_BACK =
  "Android can hold back a text with a code from Overseer for up to three hours and does not say so. A code that is missing here may have come all the same. The owner sees it at once in the phone's own messages app. Android holds none back from the phone's digital assistant, which the owner can make Overseer in its settings on this phone.";
const NOT_SHARED =
  "This phone does not share its texts yet, so what is there is unknown. Its Overseer app may be from before it could, or the phone has no SMS.";
const NO_NAMES =
  "The contacts of this phone are not here, so the names saved there are unknown. read_phone_contacts says why.";

/** The phone looks for the same, in `PhoneTexts.matches`. */
export function isFrom(wanted: string, numbers: readonly string[], address: string) {
  const isName = /\p{L}/u.test(wanted);
  if (/\p{L}/u.test(address)) return isName && hasWords(wanted, [address]);
  // The digits in a name, such as O2, are no number.
  return (isName ? numbers : [wanted, ...numbers]).some((number) => isSameNumber(number, address));
}

const newestFirst = (a: Place, b: Place) =>
  Date.parse(b.at) - Date.parse(a.at) ||
  (a.device === b.device ? b.id - a.id : a.device < b.device ? 1 : -1);

/** What goes with the texts of a phone, `answered` if it was asked. */
function stateOf(phone: Phone, answered?: boolean) {
  const { displayName: name, state, since, contacts, heldBack } = phone;
  if (state !== "on") return { name, texts: "unavailable", why: state ? WHY[state] : NOT_SHARED };
  return {
    name,
    ...(since && { receivedSince: since }),
    ...(!contacts && { contactNames: NO_NAMES }),
    ...(heldBack && { codes: HELD_BACK }),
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
      codes_held_back INTEGER NOT NULL,
      since TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS phone_texts (
      arrival INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL REFERENCES android_devices(device_id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      id INTEGER NOT NULL,
      address TEXT NOT NULL,
      text TEXT NOT NULL,
      number TEXT,
      sim TEXT,
      UNIQUE (device_id, at, id)
    ) STRICT;
  `);
}

/** A phone that is no longer paired leaves nothing here. */
export function forgetPhoneTexts(database: Database, deviceId: string) {
  database.query("DELETE FROM phone_texts WHERE device_id = ?").run(deviceId);
  database.query("DELETE FROM phone_text_access WHERE device_id = ?").run(deviceId);
}

type Shared = Pick<EnrolledAndroidDevice, "texts" | "contacts" | "photos" | "files">;
/** What each phone lets the assistant read. A phone that never said so has an app from before. */
export const phoneAccess = (database: Database) =>
  new Map(
    database
      .query<{ id: string } & Record<keyof Shared, string | null>, []>(`
        SELECT d.device_id AS id, t.state AS texts, c.state AS contacts, f.photos, f.files
        FROM android_devices d LEFT JOIN phone_text_access t USING(device_id)
        LEFT JOIN phone_contacts c USING(device_id) LEFT JOIN phone_file_access f USING(device_id)
      `)
      .all()
      .map(({ id, ...access }) => [
        id,
        Object.fromEntries(Object.entries(access).filter(([, state]) => state)) as Shared,
      ]),
  );

/**
 * The texts that each paired phone received since the owner turned this on. A phone sends them as
 * they arrive, and can be asked for others. Only the authenticated device route adds any.
 */
export class PhoneTexts {
  readonly #asked = new Map<string, Asked>();
  readonly #waiting = new Set<() => void>();
  constructor(
    private readonly database: Database,
    private readonly push?: PhoneTextsPush,
    private readonly deadline = () => AbortSignal.timeout(15_000),
    /** How long a read stays open for a text that is on its way. */
    private readonly patience = () => AbortSignal.timeout(30_000),
  ) {}

  /**
   * Returns what the phone is being asked for, or nothing if it is not paired. An upload that a
   * later one has overtaken is refused, or it would bring back what the owner turned off since.
   */
  accept(device: string, update: z.infer<typeof textsUpdate>): Query[] | "overtaken" | undefined {
    const { revision, state, codesHeldBack, since, texts } = update;
    let added = 0;
    const asked = this.database.transaction(() => {
      this.database
        .query(`
          INSERT INTO phone_text_access(device_id, revision, state, codes_held_back, since)
          SELECT device_id, ?, ?, ?, ? FROM android_devices WHERE device_id = ? AND status = 'active'
          ON CONFLICT(device_id) DO UPDATE SET revision = excluded.revision, state = excluded.state,
            codes_held_back = excluded.codes_held_back, since = excluded.since
          WHERE excluded.revision > phone_text_access.revision
        `)
        .run(revision, state, Number(codesHeldBack), since ?? null, device);
      const phone = this.#phones().find(({ id }) => id === device);
      if (!phone) return;
      if (phone.revision !== revision) return "overtaken";

      if (state !== "on") {
        this.database.query("DELETE FROM phone_texts WHERE device_id = ?").run(device);
        return [];
      }
      const add = this.database.query(`
        INSERT INTO phone_texts(device_id, at, id, address, text, number, sim)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `);
      for (const { id, at, address, text, number, sim } of texts)
        added += add.run(
          device,
          Date.parse(at),
          id,
          address,
          text,
          number ?? null,
          sim ?? null,
        ).changes;
      return [...this.#asked.values()].flatMap((open) =>
        open.device === device ? [open.query] : [],
      );
    })();
    if (added) for (const look of this.#waiting) look();
    return asked;
  }

  answer(device: string, { id, texts, more }: z.infer<typeof textsAnswer>) {
    const asked = this.#asked.get(id);
    if (asked?.device === device) asked.answer({ texts, more });
  }

  #phones() {
    return this.database
      .query<Phone, []>(`
        SELECT d.device_id AS id, d.display_name AS displayName, a.state, a.revision,
          a.codes_held_back AS heldBack, a.since, t.token, c.contacts IS NOT NULL AS contacts
        FROM android_devices d LEFT JOIN phone_text_access a USING(device_id)
        LEFT JOIN android_handoff_tokens t USING(device_id)
        LEFT JOIN phone_contacts c USING(device_id)
        WHERE d.status = 'active' ORDER BY d.created_at, d.device_id
      `)
      .all();
  }

  /** What is here of one phone. With `since`, only what came in after that, whatever its time. */
  #received(device: string, { from, numbers = [], ...range }: Omit<Query, "id">, since = 0): Page {
    const { after, before, beforeId = 0 } = range;
    const end = before ? Date.parse(before) : NEWEST_ID;
    const rows = this.database
      .query<Omit<Row, "at" | "sent"> & { at: number }, (string | number)[]>(`
        SELECT id, at, address, text, number, sim FROM phone_texts
        WHERE device_id = ? AND arrival > ? AND at >= ? AND (at < ? OR (at = ? AND id < ?))
        ORDER BY at DESC, id DESC
      `)
      .iterate(device, since, after ? Date.parse(after) : 0, end, end, beforeId);
    const wanted = function* () {
      for (const { at, number, sim, ...rest } of rows)
        if (!from || isFrom(from, numbers, rest.address))
          yield {
            ...rest,
            at: new Date(at).toISOString(),
            ...(number && { number }),
            ...(sim && { sim }),
          };
    };
    const page = fitting(wanted());
    const texts: Row[] = [];
    for (;;) {
      const { done, value } = page.next();
      if (done) return { texts, more: value };
      texts.push(value);
    }
  }

  /** The last text that came in. One that a phone sends late counts as later. */
  #newest() {
    return this.database
      .query<{ arrival: number }, []>(
        "SELECT coalesce(max(arrival), 0) AS arrival FROM phone_texts",
      )
      .get()!.arrival;
  }

  /** Until one from that sender has come in after `since`, or for as long as `patience` lasts. */
  async #arrival(sender: () => Omit<Query, "id">, since: number, signal?: AbortSignal) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const look = () => {
      const phones = this.#phones().filter(({ state }) => state === "on");
      const wanted = sender();
      if (!phones.length || phones.some(({ id }) => this.#received(id, wanted, since).texts.length))
        resolve();
    };
    this.#waiting.add(look);
    this.patience().addEventListener("abort", () => resolve(), { once: true });
    look();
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

  async #read(input: Input, signal?: AbortSignal) {
    const { from, after, before, askPhone } = input;
    const start = input.next === undefined ? undefined : place.parse(input.next);
    const since = input.wait === undefined ? undefined : arrival.parse(input.wait);
    // Looked up each time and not as a text comes in, because the contacts can change after that.
    const senderBy = ({ numbersOf }: ReturnType<typeof savedNames>) =>
      from ? { from, numbers: numbersOf(from) } : {};
    const senderNow = () => senderBy(savedNames(this.database));
    // Within one time, the phones come in the order of their IDs.
    const onwards = (device: string) =>
      start && {
        before: start.at,
        beforeId: device === start.device ? start.id : device < start.device ? NEWEST_ID : 0,
      };
    const query = (device: string, sender: Omit<Query, "id">) => ({
      ...sender,
      ...(after && { after: new Date(after).toISOString() }),
      ...(before && { before: new Date(before).toISOString() }),
      ...(!(before && start && Date.parse(before) < Date.parse(start.at)) && onwards(device)),
    });

    const asked = this.#phones().filter(({ state }) => askPhone && state === "on");
    const sought = senderNow();
    const [answers, newest] = await Promise.all([
      Promise.all(
        asked.map(async (phone) => ({
          id: phone.id,
          page: await this.#ask(phone, query(phone.id, sought), signal),
        })),
      ),
      // Taken before the texts are read, so that one that comes in meanwhile counts as later.
      (since === undefined || start
        ? Promise.resolve()
        : this.#arrival(senderNow, since, signal)
      ).then(() => this.#newest()),
    ]);

    const names = savedNames(this.database);
    const sender = senderBy(names);
    const phones = this.#phones().map((phone) => {
      const { id } = phone;
      const answer = answers.find((other) => other.id === id)?.page;
      if (phone.state !== "on") return { phone, pages: [] };
      const pages = [answer ?? this.#received(id, query(id, sender))];
      // What was waited for can have an earlier time, or have come after the phone answered.
      if (since !== undefined) pages.push(this.#received(id, { ...sender, ...onwards(id) }, since));
      return { phone, pages, answered: answer !== undefined };
    });
    const here = phones.flatMap(({ phone, pages }) =>
      pages.map(({ texts, more }, index) => ({
        more,
        texts: texts.map((text) =>
          Object.assign({}, text, { device: phone.id, phone, cameIn: index === 1 }),
        ),
      })),
    );
    const found = [
      ...new Map(here.flatMap(({ texts }) => texts).map((text) => [written(text), text])).values(),
    ].toSorted(newestFirst);
    // A page that is not the last may be missing some that are older than what it ends with.
    const known = here.flatMap(({ texts, more }) => (more ? texts.slice(-1) : []));
    const sure = found.filter((text) => known.every((last) => newestFirst(text, last) <= 0));
    // What was waited for goes first, however old it is, or a full page would leave it out.
    const first = found.filter(({ cameIn }) => cameIn && !start);
    const fits = new Set(fitting(new Set([...first, ...sure])));
    const shown = found.filter((text) => fits.has(text));
    // The next page goes on where the first text is missing, and not after an old one that came in.
    const gap = sure.findIndex((text) => !fits.has(text));
    const last = gap === 0 ? { ...sure[0]!, id: sure[0]!.id + 1 } : sure.at(gap < 0 ? -1 : gap - 1);
    return {
      texts: shown.map(({ at, address, text, sent, number, sim, phone }) => {
        const name = names.nameOf(address);
        return {
          at,
          [sent ? "to" : "from"]: address || "unknown",
          ...(name && { name }),
          text,
          phone: { name: phone.displayName, ...(number && { number }), ...(sim && { sim }) },
        };
      }),
      ...(last &&
        (shown.length < found.length || known.length > 0) && {
          next: written(last),
        }),
      newest: `arrival-${newest}`,
      phones: phones.map(({ phone, answered }) => stateOf(phone, askPhone ? answered : undefined)),
    };
  }

  /** One reader for any conversation that may see the owner's messages. */
  bind(isCurrent: () => boolean = () => true): OperatorToolBinding {
    return {
      tools: this.#phones().some(({ state }) => state) ? [phoneTextsTool] : [],
      invoke: async (name, args, { signal }) => {
        const over = { kind: "denied", reason: "This read has ended." } as const;
        const input = inputSchema.safeParse(args);
        if (name !== phoneTextsTool.name || !input.success)
          return { kind: "denied", reason: `Invalid read of texts. ${UNCHANGED}` };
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
