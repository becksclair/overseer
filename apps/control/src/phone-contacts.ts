import type { OperatorToolBinding } from "@overseer/operator-contract";
import { phoneAccessSchema, type PhoneAccess } from "@overseer/protocol";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  fitting,
  folded,
  hasWords,
  isFuller,
  isSameNumber,
  numberKey,
  UNCHANGED,
} from "./phone-records.ts";

const values = z.array(z.string()).optional();
/** Every value as it is saved on the phone. */
const contactSchema = z.strictObject({
  name: z.string(),
  nicknames: values,
  organizations: values,
  numbers: values,
  emails: values,
  addresses: values,
  birthdays: values,
  notes: values,
});
type Contact = z.infer<typeof contactSchema>;
const FIELDS = [
  "nicknames",
  "organizations",
  "numbers",
  "emails",
  "addresses",
  "birthdays",
  "notes",
] as const;

const revision = z.int().positive();
export const contactsUpdate = z.discriminatedUnion("state", [
  z.strictObject({
    revision,
    state: z.literal("on"),
    readAt: z.iso.datetime(),
    /** The same for as long as nothing in the address book changes. */
    version: z.string().min(1),
    /** Left out until the daemon says that it lacks this version. */
    contacts: z.array(contactSchema).optional(),
  }),
  z.strictObject({ revision, state: phoneAccessSchema.exclude(["on"]) }),
]);

type Phone = {
  id: string;
  displayName: string;
  /** Nothing if it never said so, because its app is from before. */
  state: PhoneAccess | null;
  version: string | null;
  readAt: string | null;
  contacts: string | null;
};
/** With the IDs of the phones that have it. */
type Shown = Contact & { phones: string[] };

const inputSchema = z.strictObject({
  query: z.string().trim().min(1).optional(),
  next: z
    .string()
    .regex(/\|[a-z0-9]{1,13}$/u)
    .optional(),
});
export const phoneContactsTool = {
  name: "read_phone_contacts",
  description:
    "Read the contacts saved on the owner's phones: names, numbers, emails, addresses, birthdays, employers and notes. " +
    "They are kept here, so this also works while a phone is asleep or offline. readAt says when each phone last sent them, " +
    "which it does soon after a change. query finds words, or a number, in any of these. " +
    "A name that was only heard can be saved with another spelling or as a nickname, so try a part of it, or leave query out to read all. " +
    "Two people can share a name, and one person can be saved more than once. " +
    "Pass next for the following page with the rest unchanged. phones says why a phone's contacts are missing.",
  inputSchema,
  validateRawArguments: true,
} as const;

const WHY: Record<Exclude<PhoneAccess, "on">, string> = {
  off: "Reading contacts is off in Overseer's settings on this phone.",
  notAllowed:
    "Android has not allowed Overseer to read contacts on this phone. The owner can allow it in Overseer's settings there.",
};
const NOT_SHARED =
  "This phone does not share its contacts yet, so whom it has saved is unknown. Its Overseer app may be from before it could.";

function matches(query: string, contact: Contact) {
  const all = [contact.name, ...FIELDS.flatMap((field) => contact[field] ?? [])];
  return (
    hasWords(query, all) ||
    (!/\p{L}/u.test(query) && (contact.numbers ?? []).some((number) => isSameNumber(query, number)))
  );
}

const isSameEmail = (a: string, b: string) => folded(a) === folded(b);
const SAME: Partial<Record<(typeof FIELDS)[number], (a: string, b: string) => boolean>> = {
  numbers: isSameNumber,
  emails: isSameEmail,
};
const share = (field: "numbers" | "emails", a: Contact, b: Contact) =>
  (a[field] ?? []).some((one) => (b[field] ?? []).some((other) => SAME[field]!(one, other)));

/** Two phones often hold the same person. A name alone does not say so, because two can share it. */
function isSamePerson(a: Contact, b: Contact) {
  if (folded(a.name) !== folded(b.name)) return false;
  return (
    share("numbers", a, b) ||
    share("emails", a, b) ||
    FIELDS.every((field) => JSON.stringify(a[field]) === JSON.stringify(b[field]))
  );
}

/** Keeps every value of both. Of one number written in two ways, the fuller stays. */
function join(a: Shown, b: Contact, phone: string): Shown {
  const joined = { ...a, phones: [...a.phones, phone] };
  for (const field of FIELDS) {
    const all = [...(a[field] ?? [])];
    const isSame = SAME[field] ?? ((one: string, other: string) => one === other);
    for (const value of b[field] ?? []) {
      const at = all.findIndex((known) => isSame(known, value));
      if (at < 0) all.push(value);
      else if (field === "numbers" && isFuller(value, all[at]!)) all[at] = value;
    }
    if (all.length) joined[field] = all;
  }
  return joined;
}

/** Its place in the list. It stays the same while others are added or removed between two pages. */
const placeOf = (contact: Shown) =>
  `${folded(contact.name)}|${Bun.hash(JSON.stringify(contact)).toString(36)}`;

export function migratePhoneContacts(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS phone_contacts (
      device_id TEXT PRIMARY KEY REFERENCES android_devices(device_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('on', 'off', 'notAllowed')),
      version TEXT,
      read_at TEXT,
      contacts TEXT CHECK (contacts IS NULL OR json_valid(contacts))
    ) STRICT;
  `);
}

/** A phone that is no longer paired leaves nothing here. */
export function forgetPhoneContacts(database: Database, deviceId: string) {
  database.query("DELETE FROM phone_contacts WHERE device_id = ?").run(deviceId);
}

/** Whose number it is and which numbers a person has, by every address book that is here now. */
export function savedNames(database: Database) {
  const people = database
    .query<{ contacts: string }, []>(`
      SELECT c.contacts FROM phone_contacts c JOIN android_devices d USING(device_id)
      WHERE d.status = 'active' AND c.contacts IS NOT NULL ORDER BY d.created_at, d.device_id
    `)
    .all()
    .flatMap(({ contacts }) => JSON.parse(contacts) as Contact[]);
  const byNumber = new Map<string, { name: string; number: string }[]>();
  for (const { name, numbers = [] } of people)
    for (const number of name ? numbers : []) {
      const key = numberKey(number);
      byNumber.set(key, [...(byNumber.get(key) ?? []), { name, number }]);
    }
  return {
    /** Every name that is saved for the number. */
    nameOf(address: string) {
      const saved = /\p{L}/u.test(address) ? [] : (byNumber.get(numberKey(address)) ?? []);
      const names = saved.flatMap(({ name, number }) =>
        isSameNumber(number, address) ? [[folded(name), name] as const] : [],
      );
      return [...new Map(names).values()].join(" / ") || undefined;
    },
    numbersOf: (wanted: string) => [
      ...new Set(
        people.flatMap(({ name, nicknames = [], numbers = [] }) =>
          hasWords(wanted, [name, ...nicknames]) ? numbers : [],
        ),
      ),
    ],
  };
}

/** The address book of each paired phone, as the phone last sent it. Nothing here changes one. */
export class PhoneContacts {
  constructor(private readonly database: Database) {}

  /** Returns whether the phone has to send its contacts, or nothing if it is not paired. */
  accept(device: string, update: z.infer<typeof contactsUpdate>): { needed: boolean } | undefined {
    return this.database.transaction(() => {
      const { changes } = this.database
        .query(`
          INSERT INTO phone_contacts(device_id, revision, state)
          SELECT device_id, ?, ? FROM android_devices WHERE device_id = ? AND status = 'active'
          ON CONFLICT(device_id) DO UPDATE SET revision = excluded.revision, state = excluded.state
          WHERE excluded.revision > phone_contacts.revision
        `)
        .run(update.revision, update.state, device);
      const phone = this.#phones().find(({ id }) => id === device);
      if (!phone) return;
      // An upload from before a later one brings nothing back.
      if (!changes) return { needed: false };

      const isKnown = update.state === "on" && update.version === phone.version;
      if (update.state === "on" && !update.contacts && !isKnown) return { needed: true };
      const kept =
        update.state !== "on"
          ? [null, null, null]
          : [
              update.version,
              update.readAt,
              update.contacts ? JSON.stringify(update.contacts) : phone.contacts,
            ];
      this.database
        .query(
          "UPDATE phone_contacts SET version = ?, read_at = ?, contacts = ? WHERE device_id = ?",
        )
        .run(...kept, device);
      return { needed: false };
    })();
  }

  #phones() {
    return this.database
      .query<Phone, []>(`
        SELECT d.device_id AS id, d.display_name AS displayName, c.state, c.version,
          c.read_at AS readAt, c.contacts
        FROM android_devices d LEFT JOIN phone_contacts c USING(device_id)
        WHERE d.status = 'active' ORDER BY d.created_at, d.device_id
      `)
      .all();
  }

  #read({ query, next }: z.infer<typeof inputSchema>) {
    const phones = this.#phones();
    const names = new Map(phones.map(({ id, displayName }) => [id, displayName]));
    const people = new Map<string, Shown[]>();
    for (const phone of phones)
      for (const saved of JSON.parse(phone.contacts ?? "[]") as Contact[]) {
        // Several accounts on a phone hold the same number, each written in its own way.
        const contact = join({ name: saved.name, phones: [] }, saved, phone.id);
        const name = folded(contact.name);
        const sharing = people.get(name) ?? [];
        people.set(name, sharing);
        const same = sharing.findIndex(
          (known) => !known.phones.includes(phone.id) && isSamePerson(known, contact),
        );
        if (same < 0) sharing.push(contact);
        else sharing[same] = join(sharing[same]!, contact, phone.id);
      }

    const found = [...people.values()]
      .flat()
      .filter((contact) => !query || matches(query, contact))
      .map((contact) => ({ contact, place: placeOf(contact) }))
      .toSorted((a, b) => (a.place < b.place ? -1 : 1))
      .filter(({ place }) => next === undefined || place > next);
    const shown = [...fitting(found)];
    return {
      contacts: shown.map(({ contact }) =>
        Object.assign({}, contact, { phones: contact.phones.map((id) => names.get(id)) }),
      ),
      ...(shown.length < found.length && { next: shown.at(-1)!.place }),
      phones: phones.map(({ displayName: name, state, readAt }) => {
        if (state === "on" && readAt) return { name, readAt };
        const why =
          state === "on" ? "The phone has not sent them yet." : state ? WHY[state] : NOT_SHARED;
        return { name, contacts: "unavailable", why };
      }),
    };
  }

  bind(isCurrent: () => boolean = () => true): OperatorToolBinding {
    return {
      tools: this.#phones().some(({ state }) => state) ? [phoneContactsTool] : [],
      invoke: async (name, args, { signal }) => {
        const input = inputSchema.safeParse(args);
        if (name !== phoneContactsTool.name || !input.success)
          return { kind: "denied", reason: `Invalid read of contacts. ${UNCHANGED}` };
        if (signal?.aborted || !isCurrent())
          return { kind: "denied", reason: "This read has ended." };
        return {
          kind: "untrusted",
          source: "phone_contacts",
          sourceLabels: [{ kind: "contacts" }],
          data: this.#read(input.data),
        };
      },
    };
  }
}
