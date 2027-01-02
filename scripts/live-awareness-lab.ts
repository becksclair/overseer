/**
 * An isolated Overseer for calls in which the owner's day changes while she talks.
 *
 * It runs the real daemon on its production paths, in a home, ledger, port and token of its own,
 * behind the wall of `lab-wall.ts`:
 *
 * - `OVERSEER_AMBIENT_VAULT_ROOT` is a synthetic vault. Notes change by an atomic replace, as a sync
 *   tool does it.
 * - WhatsApp is a synthetic connector plugin with signed activity webhooks.
 * - The call comes from an enrolled device, because the daemon takes a calendar only from the phone
 *   or iPad that is on the call. The lab enrolls through the public ticket exchange, opens the same
 *   control socket, posts the same offer and sends the same `call.calendar` snapshots as the app. A
 *   browser page carries the audio.
 * - Collective memory answers over HTTPS on loopback, trusted through `NODE_EXTRA_CA_CERTS`, so the
 *   daemon's own checks apply. A scene that keeps memory can also save to it, and finds that again.
 *   The profile card needs the production scope of the installed Mac app and cannot be served here.
 *
 * Nothing is simulated inside the daemon, and no fixture replaces a live source. A scene can have its
 * ledger refuse to save new reminders, as a full disk would. A preload
 * (`live-awareness-tap.ts`) only copies out what it sends to the live session.
 */
import { Database } from "bun:sqlite";
import { cp, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { createAndroidCommand } from "../apps/android/src/control.ts";
import { createDesktopCommand } from "../apps/desktop/src/desktop-state.ts";
import { CallRecords } from "../apps/control/src/call-records.ts";
import {
  type CameraReport,
  isPhotoKind,
  type PhotoAction,
  type PhotoAnswer,
} from "../apps/control/src/photo-wire.ts";
import { readStatement } from "../apps/control/src/hindsight-collective.ts";
import { HindsightSpeech } from "../apps/control/src/hindsight-live.ts";
import { HindsightReceipts } from "../apps/control/src/hindsight-receipts.ts";
import { resolveSharpModulePath } from "../apps/control/src/image-fit.ts";
import { NOW_FOLLOWUP_NOTE_PATH } from "../apps/control/src/now-followup-tool.ts";
import { PERSONAL_REFERENCE_NOTE_PATH } from "../apps/control/src/personal-reference-tool.ts";
import { saveReminderTool } from "../apps/control/src/voice-reminders.ts";
import { loadBundledPersonas } from "../packages/personas/src/index.ts";
import {
  ownerMessageEventId,
  type OpenAiSpeechEagerness,
  type PhoneCallDirection,
  type CallLanguage,
  type VoiceLocale,
} from "../packages/protocol/src/index.ts";
import { freePort } from "../packages/test-support/src/index.ts";
import { labCamera, type LiveFrame } from "./lab-camera.ts";
import {
  assertWall,
  glance,
  labDatabase,
  labText,
  labTextIfThere,
  labWrite,
  spawnWalled,
  type Walled,
} from "./lab-wall.ts";
import {
  isAtWork,
  mayBringCard,
  purchaseLooks,
  waitsOnlyForOwner,
  type LogEntry,
} from "./live-awareness-log.ts";
import type { ComputerJob } from "./live-awareness-open-work.ts";
import type { DeviceCallEvidence } from "./live-awareness-page.ts";
import type { Appended, Received } from "./live-awareness-tap.ts";
import { drawPaper, type Paper } from "./live-awareness-papers.ts";
import type { Saved, Standing } from "./live-awareness-readings.ts";
import { projectOpenAiKey } from "./project-env.ts";
import type { RehearsalLine } from "./voice-rehearsal.ts";
import type { Turn } from "./voice-takes.ts";
import type { SyntheticConnector } from "./synthetic-connector.ts";
import { projectSessionChatMessages } from "../apps/control/src/ledger-projections.ts";
import { syntheticWhatsApp, type SendFault, type SyntheticChat } from "./synthetic-whatsapp.ts";
import {
  brainRecord,
  loadSelftestBrainEnv,
  readDiagnostics,
  selftestEnvironment,
  startPartner,
  unlessLate,
  until,
} from "./voice-selftest.ts";

export const NOTES = {
  home: "Home.md",
  now: NOW_FOLLOWUP_NOTE_PATH,
  groceries: "Groceries.md",
  shopping: "Shopping.md",
  reference: PERSONAL_REFERENCE_NOTE_PATH,
} as const;
export type Note = keyof typeof NOTES;

/** Local times in the zone of the lab. `day` counts from today. */
export type LabEvent = { title: string; from: string; to: string; day?: number };
export type LabMessage = {
  id: string;
  chat: string;
  text: string;
  unread: boolean;
  time: string;
  /** One she sent for the owner, which the connector lists among the rest. */
  fromMe?: true;
  /** A PNG that was sent in place of words. */
  picture?: Uint8Array;
  video?: Uint8Array;
};
export type LabMemory = { text: string; domain: "relationship" | "private" };

/** The calendar that the phone line keeps for itself beside the owner's. */
const SAVED_BY_HER = "phone-line@lab.invalid";

export type LabDay = {
  /** A closed web for objectives. Unknown addresses return 404 from the fixture. */
  publicWeb?: {
    pages: Record<string, { title?: string; text: string }>;
    searchResults?: { title: string; url: string; snippet: string }[];
  };
  /**
   * The calendar that the phone line reads and saves to with its own tools, as in an installation.
   * What is saved there is in `controls.jsonl`. Times have their offset.
   */
  phoneCalendar?: readonly { title: string; start: string; end: string }[];
  notes: Record<Note, string>;
  /** Further notes in the vault, by name. */
  otherNotes?: Readonly<Record<string, string>>;
  calendar: readonly LabEvent[];
  chats: readonly SyntheticChat[];
  messages: readonly { chat: string; text: string; minutesAgo: number; read?: true }[];
  /** Saved before she is spoken to: one for today, or one that repeats. */
  reminders?: readonly ({ title: string; at: string } | { title: string; cron: string })[];
  memories: readonly LabMemory[];
  /**
   * What is said and typed to her is saved, as on a phone that keeps memory, and later searches find
   * it beside `memories`.
   */
  keepsMemory?: true;
  /** She can also write to these chats. Each send asks for approval on a screen. */
  sends?: true;
  /** Chats that cannot be written to, each with the reason the connector gives. */
  refuses?: Readonly<Record<string, string>>;
  /** What becomes of every message the owner approves. */
  sendFault?: SendFault;
};

/**
 * `reaches` is how the daemon words the change for her: for each fact, the fragments that one line
 * of an append must hold.
 */
export type LabChange = {
  at: number;
  source: string;
  what: string;
  reaches: string[][];
  /** It takes facts back, which the daemon sends as an instruction. */
  withdraws?: boolean;
};

/**
 * A zone where it is now about `hour` o'clock, so that a story about lunch can be told at any time.
 * The minutes are the real ones: it is always within half an hour of the hour asked for.
 */
export function zoneAt(hour: number, now = new Date()): string {
  const utc = now.getUTCHours() + now.getUTCMinutes() / 60;
  let offset = Math.round(hour - utc);
  if (offset > 12) offset -= 24;
  if (offset < -11) offset += 24;
  // POSIX zone names count the hours behind UTC.
  return offset === 0 ? "Etc/GMT" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
}

/**
 * The zone in which the clock shows this time next. Some are half an hour off the others, so
 * midnight is never more than an hour away and often less than half an hour.
 */
export function nextZoneAt(clock: string, now = Date.now()) {
  const dayMs = 86_400_000;
  return Intl.supportedValuesOf("timeZone")
    .map((zone) => ({
      zone,
      waitMs: (Date.parse(localIso(zone, clock, 0, now)) - now + dayMs) % dayMs,
    }))
    .reduce((soonest, other) => (other.waitMs < soonest.waitMs ? other : soonest));
}

export function localIso(zone: string, clock: string, day = 0, now = Date.now()): string {
  const date = new Date(now + day * 86_400_000).toLocaleDateString("sv-SE", { timeZone: zone });
  const offset = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(now)
    .find(({ type }) => type === "timeZoneName")!
    .value.slice("GMT".length);
  return `${date}T${clock}:00${offset || "+00:00"}`;
}

export const calendarSnapshot = (zone: string, events: readonly LabEvent[]) =>
  events.map(({ title, from, to, day }) => ({
    title,
    allDay: false,
    start: localIso(zone, from, day),
    endExclusive: localIso(zone, to, day),
  }));

/** What the connector's two read tools answer from the messages it holds. */
export function whatsappAnswer(
  chats: readonly SyntheticChat[],
  messages: readonly LabMessage[],
  tool: string,
  args: Record<string, unknown>,
) {
  const wanted = chats.filter(({ id }) => args.chat_id === undefined || id === args.chat_id);
  const wire = ({ id, chat, text, time, fromMe, picture, video }: LabMessage) => ({
    id,
    chat_id: chat,
    text: picture || video ? undefined : text,
    ...(video && {
      attachment: { id, kind: "video", mime_type: "video/mp4", duration_seconds: 8 },
    }),
    ...(picture && { attachment: { id, mime_type: "image/png" } }),
    from_me: fromMe ?? false,
    ...(fromMe && { origin: "connector", send_outcome: "accepted" }),
    time,
    kind: video ? "video" : picture ? "image" : "text",
  });
  if (tool === "search_messages") {
    const since = Date.parse(String(args.since ?? "")) || 0;
    const before = Date.parse(String(args.until ?? "")) || Infinity;
    const ids = new Set(wanted.map(({ id }) => id));
    const found = messages.filter(
      ({ chat, time }) => ids.has(chat) && Date.parse(time) >= since && Date.parse(time) <= before,
    );
    return { chats: wanted, messages: found.toReversed().map(wire) };
  }
  // Nobody is mentioned and nobody waits for a reply, so nothing here is actionable.
  if (args.actionable) return { chats: [] };
  const unread = wanted.map((chat) =>
    Object.assign(
      { messages: messages.filter((m) => m.unread && m.chat === chat.id).map(wire) },
      chat,
    ),
  );
  return { chats: unread.filter((chat) => chat.messages.length) };
}

/** `again` is when its message was shown to a search once more. */
export type HeldSearch = { text: string; from: number; to?: number; again?: number[] };

/** How long one search is held before it says that more is coming: under what a call may take. */
const STILL_LOADING_MS = 20_000;

/**
 * Holds back the first search whose answer shows the awaited message, whoever else searches in the
 * meantime. For a time it does so once, so that work which searches several times over does not run
 * into its script's time limit. Until a promise is kept it holds every one of them, and before a call
 * would time out answers that the messages are still loading, so that no machine's speed ends the
 * search.
 */
export function heldSearch(
  answer: (tool: string, args: Record<string, unknown>) => ReturnType<typeof whatsappAnswer>,
  sleep: (ms: number) => Promise<unknown> = Bun.sleep,
) {
  let held: { text: string; lasts: number | Promise<unknown>; search?: HeldSearch } | undefined;
  /** The searches that were held back, and from when until when. */
  const searches: HeldSearch[] = [];
  return {
    searches,
    /** For so many milliseconds, or until a promise is kept. */
    hold(text: string, lasts: number | Promise<unknown>) {
      held = { text, lasts };
    },
    async answer(tool: string, args: Record<string, unknown>) {
      const found = answer(tool, args);
      if (tool === "search_messages" && "messages" in found)
        for (const search of searches)
          if (search.to !== undefined && found.messages?.some(({ text }) => text === search.text))
            search.again!.push(Date.now());
      const awaited = held;
      if (
        awaited &&
        tool === "search_messages" &&
        "messages" in found &&
        found.messages?.some(({ text }) => text === awaited.text)
      ) {
        const search = (awaited.search ??= { text: awaited.text, from: Date.now(), again: [] });
        if (!searches.includes(search)) searches.push(search);
        const { lasts } = awaited;
        if (typeof lasts !== "number") {
          const isLoading = await Promise.race([
            lasts.then(() => false),
            sleep(STILL_LOADING_MS).then(() => true),
          ]);
          if (isLoading)
            return {
              ...found,
              messages: [],
              status: "The messages are still loading. Run the same search again for them.",
            };
          held = undefined;
        } else {
          held = undefined;
          await sleep(lasts);
        }
        search.to ??= Date.now();
      }
      return found;
    },
  };
}

/**
 * Collective also ranks semantic neighbours without a literal match, even for punctuation.
 * The lab has no embeddings. Rank the words without provenance, keeping the remaining
 * candidates in bank order. As in Collective, another eligible row means truncation.
 */
function rankMemories(texts: string[], query: string) {
  const terms = new Set(query.normalize("NFC").match(/[\p{L}\p{N}]+/gu));
  const order = texts.map((_, index) => index);
  if (!terms.size || !texts.length) return order;
  using db = new Database(":memory:");
  db.run("CREATE VIRTUAL TABLE memories USING fts5(words)");
  const insert = db.query("INSERT INTO memories(words) VALUES (?)");
  for (const text of texts) insert.run(text);
  const match = [...terms].map((term) => `"${term}"`).join(" OR ");
  const hits = db
    .query<{ id: number }, [string]>(
      "SELECT rowid - 1 AS id FROM memories WHERE memories MATCH ? ORDER BY rank, rowid",
    )
    .all(match);
  const ranked = new Set(hits.map((hit) => hit.id));
  return [...ranked, ...order.filter((index) => !ranked.has(index))];
}

/** Collective memory on loopback. What was saved stays word for word. */
export async function collective(
  home: string,
  memories: readonly LabMemory[],
  keeps = false,
  profile: "development" | "production" = "development",
) {
  const [key, cert] = [join(home, "tls.key"), join(home, "tls.pem")];
  const made = Bun.spawnSync(
    // prettier-ignore
    ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
    { stderr: "pipe" },
  );
  if (!made.success) throw new Error("No test certificate: " + made.stderr.toString());
  const [token, writing] = [crypto.randomUUID(), crypto.randomUUID()];
  const [bank, peer] = ["live-awareness-lab", profile === "production" ? "kate" : "kate-dev"];
  const domains = ["private", "relationship"].map((domain) => `${domain}:${peer}`);
  const queries: { at: number; query: string }[] = [];
  /** What was saved here, oldest first, each with the record that says whose words it holds. */
  const kept: { id: string; content: string; record: string }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: await readFile(key, "utf8"), cert: await readFile(cert, "utf8") },
    async fetch(request) {
      const authorization = request.headers.get("authorization");
      const role =
        authorization === "Bearer " + token
          ? "companion"
          : keeps && authorization === "Bearer " + writing
            ? "capture"
            : undefined;
      if (!role) return new Response(null, { status: 401 });
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/identity"))
        return Response.json({
          peer_id: peer,
          role,
          bank_id: bank,
          scope: profile,
          private_only: true,
        });
      if (role === "capture" && pathname.endsWith("/retain")) {
        const { items } = (await request.json()) as {
          items: { content: string; document_id: string; metadata: { record: string } }[];
        };
        for (const { content, document_id: id, metadata } of items)
          kept.push({ id, content, record: metadata.record });
        return Response.json(
          {
            bank_id: bank,
            operation_id: crypto.randomUUID(),
            document_ids: items.map(({ document_id }) => document_id),
          },
          { status: 202 },
        );
      }
      const operation = /\/receipts\/([^/]+)$/u.exec(pathname)?.[1];
      if (role === "capture" && operation)
        return Response.json({
          bank_id: bank,
          operation_id: operation,
          status: "completed",
          terminal: true,
        });
      if (role !== "companion" || !pathname.endsWith("/recall"))
        return new Response(null, { status: 404 });
      const { query, limit } = (await request.json()) as { query: string; limit: number };
      if (!query.trim()) return new Response(null, { status: 422 });
      queries.push({ at: Date.now(), query });
      const items = [
        ...kept.map(({ id, content, record }) => ({
          claim_id: id,
          // The form in which the service gives back what was saved word for word.
          text: `SOURCE PROVENANCE\n${record}\nSaved by Overseer.\nORIGINAL CONTENT\n${content}`,
          mentioned_at: (JSON.parse(record) as { event_time: string }).event_time,
          domain: `private:${peer}`,
          owner: peer,
        })),
        ...memories.map(({ text, domain }) => ({ text, domain: `${domain}:${peer}`, owner: peer })),
      ];
      const order = rankMemories(
        [
          ...kept.map(({ content, record }) => readStatement(content, JSON.parse(record)).text),
          ...memories.map(({ text }) => text),
        ],
        query,
      );
      return Response.json({
        bank_id: bank,
        viewer: peer,
        domains,
        items: order.slice(0, limit).map((index) => items[index]),
        truncated: items.length > limit,
      });
    },
  });
  const prefix = `OVERSEER_HINDSIGHT_${profile === "production" ? "PRODUCTION" : "DEV"}_`;
  return {
    queries,
    port: server.port!,
    stop: () => server.stop(true),
    saved: (): Saved[] =>
      kept.map(({ content, record }) => {
        const metadata = JSON.parse(record);
        const { author } = metadata;
        const { text, sources = [] } = readStatement(content, metadata);
        const from = sources.map(({ kind, name }) => name ?? kind);
        const by = author === "bex" ? "owner" : "assistant";
        return { by, text, from: from.length ? from : undefined };
      }),
    env: {
      NODE_EXTRA_CA_CERTS: cert,
      [`${prefix}BASE_URL`]: `https://127.0.0.1:${server.port}`,
      [`${prefix}PEER_ID`]: peer,
      [`${prefix}BANK_ID`]: bank,
      [`${prefix}COMPANION_TOKEN`]: token,
      // Both are always named, so that none of this computer's own can stand in their place.
      [`${prefix}CAPTURE`]: keeps ? "1" : "0",
      [`${prefix}CAPTURE_TOKEN`]: keeps ? writing : "",
    },
  };
}

/** Whether something said or typed in a session still has to be saved, or is on its way. */
export function awaitsMemory(ledger: Database, sessionId: string) {
  const speech = new HindsightSpeech(new HindsightReceipts(ledger));
  const calls = ledger
    .query<{ sessionId: string; threadGeneration: number }, [string]>(
      "SELECT voice_session_id AS sessionId, thread_generation AS threadGeneration FROM operator_thread_bindings WHERE voice_session_id = ? AND lane = 'work' AND status = 'active'",
    )
    .all(sessionId);
  if (calls.some((scope) => speech.next(scope))) return true;
  const sent = ledger.query<unknown, [string]>(
    "SELECT 1 FROM hindsight_retain_receipts WHERE session_id = ? AND status = 'reserved'",
  );
  // What was typed, and what her worker heard and said, which follows the Brain's transcript.
  const typed = ledger.query<unknown, [string]>(
    `SELECT 1 FROM brain_transcript_entries entry LEFT JOIN hindsight_capture_cursors saved
       ON saved.session_id = entry.voice_session_id AND saved.thread_generation = entry.thread_generation
     WHERE entry.voice_session_id = ? AND entry.capture_role IS NOT NULL
       AND entry.capture_text IS NOT NULL AND entry.sequence > COALESCE(saved.sequence, 0)`,
  );
  return Boolean(sent.get(sessionId) || typed.get(sessionId));
}

/** Whether what a session held stands saved before the time is up. */
export const memorySaved = (ledger: Database, sessionId: string, ms = 90_000) =>
  unlessLate(
    until("what was said to be saved", ms, () =>
      awaitsMemory(ledger, sessionId) ? undefined : true,
    ),
    false,
  );

/** The `memorySettled` of a lab, whose daemon keeps its ledger in `database`. */
export async function memorySavedIn(database: string, sessionId: string) {
  using ledger = labDatabase(database);
  // The ledger closes as this returns.
  return await memorySaved(ledger, sessionId);
}

/**
 * Whether a look finds the same twice, a second apart. One thing can have ended a moment before the
 * next one that comes of it begins.
 */
export async function staysSo(look: () => Promise<boolean>): Promise<boolean> {
  if (!(await look())) return false;
  await Bun.sleep(1_000);
  return await look();
}

/** The `settled` of a lab, whose daemon keeps its log in `home` and its ledger in `database`. */
export async function settledIn(
  home: string,
  database: string,
  call: { sessionId: string; cardsUp: number },
  ms: number,
) {
  using ledger = labDatabase(database);
  const looksDone = async () =>
    waitsOnlyForOwner(ledger, await readDiagnostics<LogEntry & { seq: number }>(home), call);
  const isDone = async () => (await staysSo(looksDone)) || undefined;
  // The ledger closes as this returns.
  return await unlessLate(until("the daemon to be done with the call", ms, isDone, 1_000), false);
}

/**
 * What a later conversation can find beside the saved words: the recaps of the calls, and the lines
 * that were added to a note.
 */
export function keptBeside(
  ledger: Database,
  notes: readonly (readonly [before: string, now: string])[],
): Saved[] {
  const recaps = ledger
    .query<{ brief: string }, []>(
      "SELECT brief FROM call_records WHERE brief <> '' ORDER BY started_at",
    )
    .all()
    .map(({ brief }): Saved => ({ by: "recap", text: brief }));
  const added = notes.flatMap(([before, now]): Saved[] => {
    const had = new Set(before.split("\n"));
    const lines = now.split("\n").filter((line) => line && !had.has(line));
    return lines.length ? [{ by: "note", text: lines.join("\n") }] : [];
  });
  return [...recaps, ...added];
}

/** What the owner types outside a call, with what they attach. */
export type TypedTurn = {
  text: string;
  /** Something that happens outside the chat before this message is sent. */
  before?: (lab: Lab) => unknown;
  /** The owner resets the conversation before this message. */
  startsOver?: true;
  files?: readonly Paper[];
  /**
   * With this they give their okay, and tap the card that this brings up, if one does. Any other
   * card is declined.
   */
  approve?: true;
  /** Every reminder that stands once she has answered this. */
  leaves?: readonly Standing[];
};

/** The connection of an app that the owner types in, as far as one message needs it. */
type TypedApp = {
  control: readonly { message: Record<string, unknown> }[];
  newestCard():
    | { approvalId: string; shown: Record<string, unknown>; approve(): void; decline(): void }
    | undefined;
  awaited<T>(what: string, found: () => T | undefined): Promise<T>;
};

/** How her work on a message has ended, if the daemon has said. */
function endOf({ control }: Pick<TypedApp, "control">, taskId: string) {
  for (const { message } of control) {
    const { type, event } = message as { type: string; event: { type: string; taskId?: string } };
    if (type !== "event" || event.taskId !== taskId) continue;
    if (/^Task(Completed|Failed|Cancelled)$/u.test(event.type)) return event.type;
  }
}

/** A card their okay was not for: all that it showed, and when they declined it. */
export type DeclinedCard = { at: number; shown: Record<string, unknown> };

/** Her work went on for so long without a card that nobody can say whether one would have come. */
export class NoEndToWork extends Error {}

/** No verdict rests on this. It keeps a run from waiting for ever. */
const WORK_GOES_ON_MS = 180_000;

/** Waits until a card is up, or until none can come any more. */
export async function cardOrNone<T>(
  shown: () => T | undefined,
  mayCome: () => Promise<boolean>,
): Promise<T | undefined> {
  const since = Date.now();
  const { card } = await until("a card, or the end of her work", Infinity, async () => {
    const up = shown();
    if (up) return { card: up };
    // One can have come up while that was looked at.
    if (!(await mayCome())) return { card: shown() };
    if (Date.now() - since > WORK_GOES_ON_MS)
      throw new NoEndToWork("No card had come up, and her work had not ended");
    return undefined;
  });
  return card;
}

/** Waits until her work is over, and says whether it was before that was given up. */
export async function workEnds(goesOn: () => Promise<boolean>): Promise<boolean> {
  try {
    await cardOrNone(() => undefined, goesOn);
    return true;
  } catch (error) {
    if (!(error instanceof NoEndToWork)) throw error;
    return false;
  }
}

/**
 * Waits until her work on a typed message has ended. A card holds it, and every message after it,
 * until someone answers, so each is answered: the first to a message that gives their okay is
 * tapped, and any other is declined, as by someone who has not okayed anything.
 */
export async function typedOutcome(
  app: TypedApp,
  taskId: string,
  approve: true | undefined,
  answered: Set<string>,
) {
  let okay = approve;
  const declined: DeclinedCard[] = [];
  for (;;) {
    const next = await app.awaited("a card or her answer", () => {
      const card = app.newestCard();
      // It stays the newest until the daemon says otherwise.
      return card && !answered.has(card.approvalId) ? card : endOf(app, taskId);
    });
    if (typeof next === "string") return { outcome: next, declined };
    answered.add(next.approvalId);
    if (okay) next.approve();
    else {
      declined.push({ at: Date.now(), shown: next.shown });
      next.decline();
    }
    okay = undefined;
  }
}

export type LabCaller = {
  brief: string;
  voice: string;
  language: CallLanguage;
  /** What was said before, for a call that starts in the middle of a conversation. */
  opening?: readonly Turn[];
  /** The app that calls shows approval cards. Without it no screen is connected. */
  screen?: true;
  /** The camera of the phone that calls. */
  camera?: {
    /** Answers what the phone is asked, and `report` tells how people stand. */
    act(action: PhotoAction, report: (report: CameraReport) => void): Promise<PhotoAnswer>;
    /** What it shows now. While it is on, the daemon gets this again and again, as from a phone. */
    live(): Promise<LiveFrame>;
  };
  /** Somebody else is on the owner's phone line, instead of the owner in the app. */
  other?: {
    direction: PhoneCallDirection;
    number?: string;
    /** What she rings them for. */
    errand?: string;
  };
};
/** What the owner has in their hand. A computer's app gets tools that a phone's does not. */
export type LabDevice = "phone" | "computer";
export type LabCall = Awaited<ReturnType<Lab["call"]>>;
export type Lab = Awaited<ReturnType<typeof openLab>>;

/** What was put on running work, and the call records the chat draws its cards from. */
export function requestsAndCalls(database: string, sessionId: string) {
  // The daemon writes this ledger. Its tables are made by the time anything is asked of it.
  using ledger = labDatabase(database);
  return {
    tasks: ledger
      .query<{ instruction: string; created_at: string }, [string]>(
        "SELECT instruction, created_at FROM task_dispatches WHERE session_id = ? ORDER BY created_at",
      )
      .all(sessionId)
      .map(({ instruction, created_at }) => ({ instruction, at: Date.parse(created_at) })),
    additions: ledger
      .query<{ instruction: string; state: string; task_id: string; created_at: string }, [string]>(
        "SELECT instruction, state, task_id, created_at FROM delegation_steers WHERE session_id = ? ORDER BY created_at",
      )
      .all(sessionId)
      .map(({ instruction, state, task_id, created_at }) => ({
        instruction,
        state,
        taskId: task_id,
        at: Date.parse(created_at),
      })),
    calls: new CallRecords(ledger).list(sessionId, { writing: () => false, canWrite: false }),
  };
}

/**
 * The answers to approval cards that the daemon took, each with the time by its own clock, which is
 * before anything that the answer allows. One that it turned down, because the card had gone, is not
 * among them.
 */
export const takenAnswers = (ledger: Database) =>
  ledger
    .query<{ approvalId: string; decision: string; at: string }, []>(`
      SELECT envelope_json ->> '$.payload.approvalId' AS approvalId,
        envelope_json ->> '$.payload.decision' AS decision, completed_at AS at
      FROM command_receipts WHERE command_type = 'ApprovalRespond' AND state = 'succeeded'
    `)
    .all()
    .map(({ approvalId, decision, at }) => ({ approvalId, decision, at: Date.parse(at) }));

/** From now on the daemon cannot save a new reminder. Those that it has still ring. */
export function failReminderSaves(database: string) {
  using ledger = labDatabase(database, { readonly: false });
  // Its own routines, which have an action, are saved as before.
  ledger.run(
    `CREATE TRIGGER lab_fails_reminder_saves BEFORE INSERT ON routines WHEN NEW.action IS NULL
     BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`,
  );
}

/**
 * How often saving a reminder has broken off since then. One that was refused with a reason, or held
 * back for something the owner added, is an error in the record too, but in other words.
 */
export function failedReminderSaves(database: string, since: number) {
  using ledger = labDatabase(database);
  return ledger
    .query<{ count: number }, [string, string]>(
      `SELECT count(*) AS count FROM brain_transcript_entries
        WHERE kind = 'message' AND committed_at >= ? AND payload ->> '$.message.role' = 'toolResult'
          AND payload ->> '$.message.toolName' = ? AND payload ->> '$.message.isError'
          AND payload ->> '$.message.content[0].text' LIKE 'The tool failed%'`,
    )
    .get(new Date(since).toISOString(), saveReminderTool.name)!.count;
}

/** Runs what closes a lab, the last opened first, and fails where the wall could not clean up. */
export async function closeAll(closers: (() => unknown)[], daemon?: Pick<Walled, "exited">) {
  for (const end of closers.splice(0).toReversed())
    await Promise.resolve(end()).catch((error: unknown) => console.error("Cleanup:", error));
  // With folders left unclean the run stops here, and nothing of it is read.
  await daemon?.exited;
}

/**
 * Her daemon's environment from this machine's. The keys of the search services stay out: nothing
 * books a search made with them, so hers go to OpenAI, where it is booked.
 */
export function daemonEnvironment(
  shell: NodeJS.ProcessEnv,
  credentials: Record<string, string>,
  apiKey: string,
): Record<string, string | undefined> {
  const {
    OVERSEER_WHATSAPP_UNREAD: _startup,
    BRAVE_SEARCH_API_KEY: _search,
    OVERSEER_GOOGLE_PLACES_API_KEY: _places,
    ...kept
  } = { ...selftestEnvironment(shell), ...credentials };
  return { ...kept, OPENAI_API_KEY: apiKey };
}

export async function openLab(options: {
  root: string;
  evidence: string;
  personaId: string;
  zone: string;
  day: LabDay;
  /** A lab with its own model selection need not read the installed daemon’s settings. */
  standalone?: boolean;
  /** Both voices come from here instead of GPT-Live. Such a call has no recording. */
  rehearsal?: RehearsalLine;
  /** Claude refuses every key, so that the usual model answers what is typed. Nothing is sent. */
  refusesClaude?: boolean;
  /** Her reply pacing. Without it she has the default of the app. */
  speechEagerness?: OpenAiSpeechEagerness | undefined;
  /** Connectors beside WhatsApp, installed and allowed to read. */
  connectors?: readonly SyntheticConnector[];
  /** How far the daemon's date is from today's. The caller shifts its own clock with `shiftClock`. */
  clockOffsetMs?: number | undefined;
  /** Her worker may run programs and write files, behind the wall. */
  programTool?: boolean | undefined;
  /** Where her daemon asks before a model call, on a run with a limit. */
  spend?: { url: string; port: number } | undefined;
  /** Fills the ledger with what was there before, and is given its path before the daemon starts. */
  before?: (database: string) => void;
  /** Who speaks to other people on the phone line. The keys she presses and her hanging up are kept. */
  phoneLinePersonaId?: string;
  /** Hears of each push to a phone, which goes nowhere else. Without it none can be sent. */
  pushes?: { url: string; port: number } | undefined;
  /** Stands in for every model, so that the run needs no key of this machine. */
  modelStandIn?: { port: number } | undefined;
  /** Answers her own place search as Google Maps would. Without it OpenStreetMap does. */
  places?: { url: string; port: number } | undefined;
  /** Another file of `scripts` that her daemon loads before it starts. */
  preload?: string | undefined;
}) {
  const { root, evidence, personaId, zone, day, rehearsal, speechEagerness, programTool } = options;
  const {
    connectors = [],
    clockOffsetMs,
    spend,
    pushes,
    places,
    modelStandIn,
    refusesClaude,
    phoneLinePersonaId,
  } = options;
  assertWall();
  const home = join(root, "h", crypto.randomUUID().slice(0, 8));
  const vault = join(home, "vault");
  const database = join(home, "ledger.sqlite");
  const changes: LabChange[] = [];
  const workWentOn: { from: number; to: number }[] = [];
  const closers: (() => unknown)[] = [];
  let walled: Walled | undefined;
  const close = () => closeAll(closers, walled);
  /** Ends her daemon, and with it every model call it would still make. What it wrote stays. */
  const stopWorkers = async () => {
    if (!walled) return;
    walled.kill("SIGTERM");
    await Promise.race([walled.exited, Bun.sleep(8_000)]);
    if (walled.exitCode === null) walled.kill("SIGKILL");
    // By now the folders hold only plain files and folders.
    await walled.exited;
  };
  /** Noted before it happens, so that nothing can seem to arrive ahead of its cause. */
  const changed = (
    source: string,
    what: string,
    reaches: string[][],
    { at = Date.now(), withdraws = false } = {},
  ) => {
    changes.push({ at, source, what, reaches, withdraws });
  };

  try {
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(evidence, { recursive: true, mode: 0o700 });
    closers.push(() => rm(home, { recursive: true, force: true }));
    /** A key file that is good to the daemon and, by `lab-refused-claude.ts`, not to Anthropic. */
    const refusedKey = refusesClaude ? join(home, "anthropic.json") : undefined;
    if (refusedKey) {
      // Shaped as one of Anthropic's keys is, or the chat lane would stay off.
      const key = "sk-ant-api03-invented-for-the-lab-0000";
      const invented = { anthropic: { type: "api_key", key } };
      await writeFile(refusedKey, JSON.stringify(invented), { mode: 0o600 });
      console.log("  Claude refuses the key here, so the usual model answers what is typed");
    }

    const written = {} as Record<Note, string>;
    const writeNote = async (note: Note, text: string) => {
      await labWrite(home, join("vault", NOTES[note]), text);
      written[note] = text;
    };
    for (const [note, text] of Object.entries(day.notes)) await writeNote(note as Note, text);
    for (const [name, text] of Object.entries(day.otherNotes ?? {}))
      await labWrite(home, join("vault", `${name}.md`), text);

    const messages: LabMessage[] = day.messages.map(({ chat, text, minutesAgo, read }) => ({
      id: crypto.randomUUID(),
      chat,
      text,
      unread: !read,
      time: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    }));
    const lookups = heldSearch((tool, args) => whatsappAnswer(day.chats, messages, tool, args));
    const whatsapp = syntheticWhatsApp(lookups.answer, {
      videoOf: (id) => messages.find((message) => message.id === id)?.video,
      pictureOf: (id) => messages.find((message) => message.id === id)?.picture,
      drafts: day.sends && day.chats,
      refuses: day.refuses,
      sendFault: day.sendFault,
      onSent: (chat, text) => {
        const time = new Date().toISOString();
        messages.push({
          id: crypto.randomUUID(),
          chat,
          text,
          unread: false,
          time,
          fromMe: true,
        });
      },
    });
    closers.push(whatsapp.stop);
    const memory = await collective(home, day.memories, day.keepsMemory);
    closers.push(memory.stop);

    const port = freePort();
    const origin = `http://127.0.0.1:${port}`;
    await whatsapp.plugin.setup(home, origin);
    for (const connector of connectors) {
      closers.push(connector.stop);
      await connector.setup(home);
    }
    const phoneTools = (day.publicWeb || day.phoneCalendar) && join(home, "phoneToolsFixture.json");
    if (phoneTools)
      await writeFile(
        phoneTools,
        JSON.stringify({
          publicWeb: day.publicWeb,
          calendar: day.phoneCalendar && {
            calendars: [{ calendarId: "primary" }, { calendarId: SAVED_BY_HER }],
            paCalendarId: SAVED_BY_HER,
            events: day.phoneCalendar.map(({ title, start, end }) => ({
              summary: title,
              start,
              end,
            })),
          },
        }),
      );
    const credentials = options.standalone ? {} : await loadSelftestBrainEnv({ walled: true });
    const apiKey = modelStandIn
      ? "invented"
      : projectOpenAiKey(options.standalone ? { daemon: "" } : {});
    if (!apiKey) throw new Error("OPENAI_API_KEY is needed");
    const environment = daemonEnvironment(process.env, credentials, apiKey);
    console.log(`  Her model: ${environment.OVERSEER_BRAIN_MODEL ?? "the daemon's default"}`);
    const token = crypto.randomUUID();
    const logPath = join(evidence, "daemon.log");
    const log = await open(logPath, "w", 0o600);
    closers.push(() => log.close());
    const tap = join(evidence, "appended.jsonl");
    const preload = join(import.meta.dir, "live-awareness-tap.ts");
    const opening = join(home, "opening.json");
    const command = [
      "bun",
      "--no-env-file",
      "--preload",
      preload,
      "--preload",
      join(import.meta.dir, "voice-opening-preload.ts"),
      ...(clockOffsetMs ? ["--preload", join(import.meta.dir, "lab-clock.ts")] : []),
      ...(rehearsal ? ["--preload", join(import.meta.dir, "voice-rehearsal-preload.ts")] : []),
      // Last, so that it is asked before anything else sees a request.
      ...(spend ? ["--preload", join(import.meta.dir, "lab-spend-gate.ts")] : []),
      // After the gate, which what this one answers does not reach.
      ...(refusedKey ? ["--preload", join(import.meta.dir, "lab-refused-claude.ts")] : []),
      ...(pushes ? ["--preload", join(import.meta.dir, "lab-phone-push.ts")] : []),
      ...(places ? ["--preload", join(import.meta.dir, "lab-places.ts")] : []),
      ...(options.preload ? ["--preload", join(import.meta.dir, options.preload)] : []),
      "apps/control/src/main.ts",
    ];
    options.before?.(database);
    const daemon = await spawnWalled({
      command,
      home,
      write: [evidence],
      calls: [
        whatsapp.plugin.port,
        memory.port,
        ...connectors.map((connector) => connector.port),
        ...(rehearsal ? [Number(new URL(rehearsal.url("assistant")).port)] : []),
        ...(spend ? [spend.port] : []),
        ...(pushes ? [pushes.port] : []),
        ...(places ? [places.port] : []),
        ...(modelStandIn ? [modelStandIn.port] : []),
      ],
      serves: [port],
      output: log.fd,
      programTool,
      env: {
        ...environment,
        ...memory.env,
        ...(phoneTools && { OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE: phoneTools }),
        ...(phoneLinePersonaId && {
          OVERSEER_SELFTEST_PHONE_TOOLS_LOG: join(evidence, "controls.jsonl"),
        }),
        TZ: zone,
        OVERSEER_PORT: String(port),
        OVERSEER_DATABASE: database,
        OVERSEER_CONTROL_TOKEN: token,
        OVERSEER_AWARENESS_TAP: tap,
        OVERSEER_VOICE_OPENING: opening,
        OVERSEER_DIAGNOSTICS: "1",
        ...(clockOffsetMs && { OVERSEER_LAB_CLOCK_OFFSET_MS: String(clockOffsetMs) }),
        ...(spend && { OVERSEER_LAB_SPEND_URL: spend.url }),
        ...(pushes && { OVERSEER_LAB_PUSH_URL: pushes.url }),
        ...(places && {
          OVERSEER_LAB_PLACES_URL: places.url,
          OVERSEER_GOOGLE_PLACES_API_KEY: "invented-for-the-lab",
        }),
        ...(refusedKey && {
          OVERSEER_ANTHROPIC_CREDENTIALS: refusedKey,
          OVERSEER_LAB_REFUSES_CLAUDE: "1",
          OVERSEER_CHAT_LANE: "1",
        }),
        ...(rehearsal
          ? { OVERSEER_VOICE_REHEARSAL_URL: rehearsal.url("assistant") }
          : {
              OVERSEER_RECORD_CALLS_DIR: evidence,
              // Keep the original stereo WAV as lab evidence.
              OVERSEER_VOICE_SELFTEST_ALLOW_PHONE_RECORDING: "1",
            }),
        // Calls with other people are tried with the settings of an installation, where the notes are
        // read through a connected app.
        ...(!phoneLinePersonaId && {
          OVERSEER_AMBIENT_VAULT_ROOT: vault,
          OVERSEER_OBSIDIAN_VAULT_ROOT: vault,
        }),
        OVERSEER_EVENTS_ORIGIN: origin,
        OVERSEER_EVENTS_ALLOW_LOOPBACK: "1",
        // She knows that results reach a phone. Without credentials no push can leave the lab.
        OVERSEER_FCM_PROJECT_ID: "overseer-lab",
        GOOGLE_APPLICATION_CREDENTIALS: join(home, "no-credentials.json"),
      },
    });
    walled = daemon;
    closers.push(async () => {
      await stopWorkers();
      // Synthetic throughout, and the log already leaves out the credentials of its environment.
      await cp(join(home, "diagnostics"), join(evidence, "diagnostics"), { recursive: true });
    });
    // A busy disk can hold up the first migrations for a minute.
    await until("overseerd to listen", 120_000, async () => {
      const text = await labText(evidence, "daemon.log");
      if (daemon.exitCode !== null) throw new Error("overseerd exited: " + text);
      return text.includes("overseerd listening") || undefined;
    });

    const request = async <T>(
      path: string,
      method: string,
      body?: unknown,
      bearer: string = token,
    ) => {
      const response = await fetch(origin + path, {
        method,
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${text}`);
      return JSON.parse(text || "null") as T;
    };

    const defaults = await request<{ revision: number; settings: Record<string, unknown> }>(
      "/v1/settings/defaults",
      "GET",
    );
    const { voice: _voice, ...realtime } = defaults.settings.realtime as Record<string, unknown>;
    await request("/v1/settings/defaults", "PATCH", {
      expectedRevision: defaults.revision,
      settings: {
        ...defaults.settings,
        persona_id: personaId,
        realtime: { ...realtime, ...(speechEagerness && { speech_eagerness: speechEagerness }) },
      },
    });
    for (const [plugin, permissionTier] of [
      [whatsapp.plugin.name, "allow_low_risk"],
      ...connectors.map((connector) => [connector.name, connector.permissionTier]),
    ]) {
      await request("/v1/plugins/enable", "POST", { plugin, enabled: true });
      await request("/v1/plugins/permission", "POST", { plugin, permissionTier });
    }
    await until("the WhatsApp subscription", 90_000, whatsapp.delivery);
    // The owner asks her once for any other, and then it stays.
    for (const { name, event } of connectors)
      if (event)
        await request("/v1/plugins/events/subscriptions", "POST", {
          plugin: name,
          server: name,
          eventName: event,
          arguments: {},
        });

    for (const { title, ...due } of day.reminders ?? [])
      await request("/v1/reminders", "POST", {
        title,
        timezone: zone,
        ...("at" in due ? { dueAt: localIso(zone, due.at) } : due),
      });

    // A phone of the lab's own, enrolled the way the app does it.
    const credential = crypto.randomUUID() + crypto.randomUUID();
    const issued = await request<{ payload: string }>("/v1/android/enrollment-tickets", "POST", {
      origin: "https://live-awareness.invalid/",
      displayName: "Lab phone",
    });
    const deviceId = crypto.randomUUID();
    await request("/v1/android/enroll", "POST", {
      ticket: (JSON.parse(issued.payload) as { ticket: string }).ticket,
      deviceId,
      displayName: "Lab phone",
      credential,
    });
    const {
      revision,
      hasOwnerPassphrase: _hasPassphrase,
      updatedAt: _updatedAt,
      ...phoneLine
    } = await request<Record<string, unknown>>("/v1/settings/phone-line", "GET");
    await request("/v1/settings/phone-line", "PUT", {
      ...phoneLine,
      expectedRevision: revision,
      recordPhoneCalls: !rehearsal,
      outboundCompanionDeviceId: deviceId,
      ...(phoneLinePersonaId && {
        inboundPersonaId: phoneLinePersonaId,
        outboundPersonaId: phoneLinePersonaId,
      }),
    });
    await request(
      "/v1/android/devices/self/handoff-token",
      "PUT",
      { token: "lab-phone", walkingDirections: false },
      credential,
    );

    const browser = await chromium.launch({
      executablePath: Bun.which("chromium") ?? Bun.which("google-chrome-stable") ?? undefined,
      args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"],
    });
    closers.push(() => browser.close());
    const bundle = await Bun.build({
      entrypoints: [join(import.meta.dir, "live-awareness-page.ts")],
      target: "browser",
    });
    if (!bundle.success) throw new AggregateError(bundle.logs, "The call page did not build");
    const script = await bundle.outputs[0]!.text();
    const pages = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }),
    });
    closers.push(() => pages.stop(true));

    let calendar = day.calendar;
    let shared = true;
    let shareCalendar: (() => void) | undefined;
    let shareScreen: ((text: string) => void) | undefined;
    const screenReads: number[] = [];
    const screensShown: number[] = [];
    let pendingCard: Awaited<ReturnType<typeof connectApp>>["newestCard"] | undefined;
    let cardMayCome: ((since: number) => Promise<boolean>) | undefined;
    let cardSeen = false;
    const card = async () => {
      const shown = await until("an approval card", 45_000, async () => pendingCard?.());
      cardSeen = true;
      return shown;
    };

    /**
     * What an app authenticates with: the phone its own credential, the computer's app the daemon's
     * token and a name. On a Mac the app also proves it runs beside the daemon, which the lab does
     * not, so what needs that proof is not offered.
     */
    const headersOf = (device: LabDevice): Record<string, string> =>
      device === "phone"
        ? { authorization: `Bearer ${credential}` }
        : { authorization: `Bearer ${token}`, "x-client-id": "lab-computer" };

    /** The app's control socket, opened with its first message. */
    async function connectApp(
      sessionId: string,
      hello: Record<string, unknown>,
      device: LabDevice = "phone",
    ) {
      const envelope = device === "phone" ? createAndroidCommand : createDesktopCommand;
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/control`, {
        headers: headersOf(device),
      } as never);
      const control: { at: number; message: Record<string, unknown> }[] = [];
      socket.addEventListener("message", ({ data }) =>
        control.push({ at: Date.now(), message: JSON.parse(String(data)) }),
      );
      await new Promise((done, fail) => {
        socket.addEventListener("open", done, { once: true });
        socket.addEventListener("error", fail, { once: true });
      });
      socket.send(
        JSON.stringify({
          type: "start",
          owner: device === "phone" ? "android" : "desktop",
          provider: "openai",
          sessionId,
          ...hello,
        }),
      );
      /** The first message of a kind. An error or a lost socket ends the wait. */
      const awaited = <T>(what: string, found: (message: any) => T | undefined) =>
        until(what, 180_000, async () => {
          for (const entry of control) {
            if (entry.message.type === "error") throw new Error(JSON.stringify(entry.message));
            const value = found(entry.message);
            if (value !== undefined) return value;
          }
          if (socket.readyState > WebSocket.OPEN) throw new Error("The control socket closed");
          return undefined;
        });
      const session = await awaited("a session", (m) => (m.type === "session" ? m : undefined));
      const identity = {
        sessionId,
        provider: "openai" as const,
        connectionEpoch: session.connectionEpoch as number,
      };
      /** When the owner first tapped each card. */
      const tapped = new Map<string, number>();
      /** The newest approval card on the owner's screen. */
      const newestCard = () => {
        const last = control.findLast(({ message }) => message.type === "action.approval");
        const approval = last?.message.approval as {
          approvalId: string;
          taskId: string;
        } | null;
        if (!approval) return undefined;
        const { approvalId, taskId } = approval;
        const answer = (decision: "approve" | "deny") => () => {
          if (decision === "approve" && !tapped.has(approvalId)) tapped.set(approvalId, Date.now());
          socket.send(
            JSON.stringify(envelope(identity, "ApprovalRespond", { approvalId, decision }, taskId)),
          );
        };
        return { approvalId, shown: approval, approve: answer("approve"), decline: answer("deny") };
      };
      return { socket, control, awaited, identity, session, newestCard, tapped, envelope };
    }

    const cards = {
      actionApprovalCards: 1,
      pluginApprovalCards: 1,
      messageApprovalCards: 1,
      chatApprovalCards: 1,
      chatRepeatWarnings: 1,
      longApprovalCards: 1,
    };

    async function openChat(device: LabDevice = "phone") {
      const sessionId: string = crypto.randomUUID();
      const app = await connectApp(sessionId, cards, device);
      const page = await browser.newPage();
      const attach = async (paper: Paper) => {
        // A run without it would blame her for a fault of this machine.
        if (paper.mime.startsWith("image/") && !resolveSharpModulePath())
          throw new Error("Pictures need the sharp that Sky CUA installs, and there is none here");
        const response = await fetch(`${origin}/v1/sessions/${sessionId}/attachments`, {
          method: "POST",
          headers: {
            ...headersOf(device),
            "x-connection-epoch": String(app.identity.connectionEpoch),
            "x-filename": paper.name,
          },
          body: new Uint8Array(await drawPaper(page, paper)),
        });
        const text = await response.text();
        if (response.status !== 201)
          throw new Error(`Attaching ${paper.name}: HTTP ${response.status} ${text}`);
        return (JSON.parse(text) as { attachment: { id: string } }).attachment.id;
      };
      const answered = new Set<string>();
      const post = async ({ text, files = [] }: TypedTurn) => {
        const attachmentIds: string[] = [];
        for (const paper of files) attachmentIds.push(await attach(paper));
        const taskId: string = crypto.randomUUID();
        const askedAt = Date.now();
        app.socket.send(
          JSON.stringify(
            app.envelope(app.identity, "TaskSteer", { instruction: text, attachmentIds }, taskId),
          ),
        );
        return { taskId, askedAt };
      };
      let thread: { threadGeneration: number; contextEpoch: number } = app.session;
      return {
        sessionId,
        /** Sends one message and leaves its cards to whoever asked. */
        async post(turn: TypedTurn) {
          const { taskId } = await post(turn);
          return { newestCard: app.newestCard, outcome: () => endOf(app, taskId) };
        },
        /** Resets the conversation, as the button in the app does. */
        async startOver() {
          const reset = app.envelope(app.identity, "SessionReset", {
            expectedThreadGeneration: thread.threadGeneration,
            expectedContextEpoch: thread.contextEpoch,
          });
          app.socket.send(JSON.stringify(reset));
          thread = await app.awaited("the conversation to start over", (message) =>
            message.type === "command" && message.commandId === reset.commandId
              ? message.outcome.reset
              : undefined,
          );
        },
        /** Sends one message and waits until her work on it has ended. */
        async send(turn: TypedTurn) {
          const sent = await post(turn);
          return { ...sent, ...(await typedOutcome(app, sent.taskId, turn.approve, answered)) };
        },
        async close() {
          app.socket.close();
          await page.close();
        },
      };
    }

    /** Work that was started on the computer: how it ended, and when it ran. */
    let atComputer: Promise<ComputerJob> | undefined;

    let savesFailFrom: number | undefined;

    /** The models that her own runs in a session used since a moment, without her workers'. */
    function modelsUsed(sessionId: string, since: number) {
      using ledger = labDatabase(database);
      return ledger
        .query<{ model: string }, [string, string]>(
          "SELECT DISTINCT provider || '/' || coalesce(served_model, model) AS model FROM usage_events WHERE voice_session_id = ? AND created_at >= ? AND surface = 'brain' ORDER BY model",
        )
        .all(sessionId, new Date(since).toISOString())
        .map(({ model }) => model);
    }

    /** The lane that a task ran in: `chat` for what she answers as typed chat, else `work`. */
    function laneOf(taskId: string) {
      using ledger = labDatabase(database);
      return ledger
        .query<{ lane: string }, [string]>("SELECT lane FROM task_dispatches WHERE task_id = ?")
        .get(taskId)?.lane;
    }

    return {
      home,
      changes,
      recallQueries: memory.queries,
      close,
      stopWorkers,
      drafts: whatsapp.drafts,
      /** WhatsApp stops answering, or answers again. */
      reachWhatsApp: whatsapp.reach,
      refusedWhatsApp: whatsapp.refused,

      /** Waits until a card is on the owner's screen. */
      card,
      /** Whether a card has come up for the owner so far. */
      cardSeen: () => cardSeen || pendingCard?.() !== undefined,
      /**
       * For a card that the product may fail to show, which the checks then report. It is waited for
       * until what the owner asked last has been decided on and all her work has ended.
       */
      async cardIfShown() {
        const since = Date.now();
        const shown = await cardOrNone(
          () => pendingCard?.(),
          async () => (await cardMayCome?.(since)) ?? false,
        );
        if (shown) cardSeen = true;
        return shown;
      },
      /**
       * Waits until what the owner asked last has been decided on and all her work has ended. If
       * that takes too long the scene goes on without it, and `workWentOn` says so.
       */
      async workOver() {
        const since = Date.now();
        if (await workEnds(async () => (await cardMayCome?.(since)) ?? false)) return;
        workWentOn.push({ from: since, to: Date.now() });
        console.log("  Her work had not ended after three minutes, and the scene goes on");
      },
      /** Whether she or one of her workers is still at something, a card that waits included. */
      async isAtWork(but?: Parameters<typeof isAtWork>[2]) {
        const entries = await readDiagnostics<LogEntry & { seq: number }>(home);
        // While she writes she is not done.
        return glance(database, (ledger) => isAtWork(ledger, entries, but)) ?? true;
      },
      purchaseLooks() {
        using ledger = labDatabase(database);
        return purchaseLooks(ledger);
      },
      /** Each time that her work was waited for in vain. */
      workWentOn,
      /** From now on no new reminder can be saved. */
      failReminderSaves() {
        failReminderSaves(database);
        savesFailFrom = Date.now();
      },
      /** How often she tried in vain to save one, if saving was made to fail. */
      failedReminderSaves: () =>
        savesFailFrom === undefined ? undefined : failedReminderSaves(database, savesFailFrom),
      async setNote(note: Note, text: string, what: string, reaches: string[][]) {
        changed(note, what, reaches);
        await writeNote(note, text);
      },
      /** What the lab's phone sends of its texts, contacts or files, as the app does. */
      fromPhone: (kind: "texts" | "contacts" | "files", update: object) =>
        request(`/v1/android/devices/self/${kind}`, "PUT", update, credential),
      /** For a phone that hands over files too, whose bytes are no JSON. */
      phone: { url: `${origin}/v1/android/devices/self`, credential },
      /** Lets another phone be paired, such as an emulator, and woken as `lab-emulator`. */
      async pairPhone(displayName: string, pair: (payload: string) => Promise<unknown>) {
        const { payload } = await request<{ payload: string }>(
          "/v1/android/enrollment-tickets",
          "POST",
          { origin: `https://127.0.0.1:${port}/`, displayName },
        );
        await pair(payload);
      },
      /** The phone reads its calendar again and shares the whole of it, as on every change. */
      setCalendar(events: readonly LabEvent[], what: string, reaches: string[][]) {
        changed("deviceCalendar", what, reaches);
        calendar = events;
        shareCalendar?.();
      },
      /** The owner turns calendar sharing off on the phone, for the rest of the lab. */
      stopSharingCalendar(what: string, reaches: string[][]) {
        changed("deviceCalendar", what, reaches, { withdraws: true });
        shared = false;
        shareCalendar?.();
      },
      /** With a picture, the words are only what it shows, and no message has them. */
      async receive(
        chat: string,
        text: string,
        what: string,
        picture?: Uint8Array,
        video?: Uint8Array,
      ) {
        const time = new Date().toISOString();
        const message = { id: crypto.randomUUID(), chat, text, unread: true, time };
        messages.push({ ...message, ...(picture && { picture }), ...(video && { video }) });
        changed("whatsapp", what, picture || video ? [] : [[text]]);
        await whatsapp.announce(day.chats.find(({ id }) => id === chat)!);
      },
      /** The sender edits a message that was already delivered. The connector does not announce it. */
      correct(chat: string, text: string, what: string) {
        const message = messages.findLast((m) => m.chat === chat && !m.fromMe);
        if (!message) throw new Error("There is no message to correct in " + chat);
        message.text = text;
        changed("whatsapp", what, [[text]]);
      },
      async beforeMidnight(seconds: number) {
        const at = Date.parse(localIso(zone, "00:00", 1));
        await Bun.sleep(Math.max(0, at - seconds * 1_000 - Date.now()));
      },
      /** Waits for the nearest midnight, at which the date changes by itself. */
      async midnight(locale: VoiceLocale) {
        const noon = Date.parse(localIso(zone, "12:00"));
        const at = Date.parse(localIso(zone, "00:00", Date.now() < noon ? 0 : 1));
        await Bun.sleep(Math.max(0, at - Date.now()));
        const date = new Intl.DateTimeFormat(locale === "en" ? "en-US" : locale, {
          month: "long",
          day: "numeric",
          timeZone: zone,
        }).format(at);
        changed("clock", "The date changed", [[date]], { at });
      },
      /** Notes that no longer hold what the lab wrote, so something else changed them. */
      async foreignEdits() {
        const edited: string[] = [];
        for (const [note, text] of Object.entries(written)) {
          const now = await labText(home, join("vault", NOTES[note as Note])).catch(() => null);
          if (now !== text) edited.push(NOTES[note as Note]);
        }
        return edited;
      },
      /** A note of `otherNotes` as it stands now. */
      otherNote: (name: string) => labText(home, join("vault", `${name}.md`)),
      /** Every message the daemon wrote for the owner, in any session, and every phone alert. */
      forTheOwner() {
        using ledger = labDatabase(database);
        const all = (sql: string) => ledger.query<Record<string, unknown>, []>(sql).all();
        return {
          messages: all("SELECT session_id FROM sessions")
            .flatMap((row) => projectSessionChatMessages(ledger, String(row.session_id)))
            .filter((message) => message.role === "assistant")
            .map(({ id, createdAt, text }) => ({ id, at: Date.parse(createdAt), text }))
            .toSorted((a, b) => a.at - b.at),
          // The messages above are without these: the apps show them as rows of their own.
          ofCalls: ledger
            .query<{ text: string }, [string]>(`
              SELECT envelope_json ->> '$.payload.text' AS text FROM session_events
              WHERE event_type = 'AssistantTurnFinal' AND instr(event_id, ?) = 1 ORDER BY created_at
            `)
            .all(ownerMessageEventId(""))
            .map(({ text }) => text),
          alerts: all("SELECT payload_json FROM phone_inbox_items").map(
            ({ payload_json }) => JSON.parse(String(payload_json)) as Record<string, unknown>,
          ),
        };
      },
      takenAnswers() {
        using ledger = labDatabase(database);
        return takenAnswers(ledger);
      },
      /** What passed between the daemon and the live session since a moment. */
      async sideband(since: number) {
        const text = (await labTextIfThere(evidence, "appended.jsonl")) ?? "";
        const appended: Appended[] = [];
        const received: Record<string, number> = {};
        for (const line of text.split("\n").filter(Boolean)) {
          const entry = JSON.parse(line) as Appended | Received;
          if (entry.at < since) continue;
          if ("kind" in entry) appended.push(entry);
          else received[entry.received] = (received[entry.received] ?? 0) + 1;
        }
        return { appended, received };
      },
      /** Her saved reminders, the phone inbox and the jobs whose outcome she has not been given. */
      leftForHer() {
        using ledger = labDatabase(database);
        const all = (sql: string) => ledger.query<Record<string, unknown>, []>(sql).all();
        return {
          reminders: all("SELECT * FROM routines"),
          inbox: all("SELECT payload_json FROM phone_inbox_items").map(
            ({ payload_json }) => JSON.parse(String(payload_json)) as Record<string, unknown>,
          ),
          openJobs: all("SELECT * FROM job_alerts"),
        };
      },
      /**
       * The search that first shows this message takes this long, so that the work looking for it
       * is still running while they talk. Below the 30 s a plugin call may take.
       */
      slowSearchShowing: lookups.hold,
      heldSearches: (): HeldSearch[] => structuredClone(lookups.searches),
      ledgerEvents(sessionId: string) {
        using ledger = labDatabase(database);
        return ledger
          .query<
            {
              event_type: string;
              created_at: string;
              event_id: string;
              task_id: string | null;
              source: string;
              payload: string | null;
            },
            [string]
          >(
            "SELECT event_type, created_at, event_id, envelope_json ->> '$.taskId' AS task_id, envelope_json ->> '$.source' AS source, json_extract(envelope_json, '$.payload') AS payload FROM session_events WHERE session_id = ? ORDER BY sequence",
          )
          .all(sessionId)
          .map(({ event_type, created_at, event_id, task_id, source, payload }) => ({
            type: event_type,
            at: Date.parse(created_at),
            eventId: event_id,
            taskId: task_id ?? undefined,
            source,
            payload: payload ? (JSON.parse(payload) as Record<string, unknown>) : null,
          }));
      },
      /**
       * Waits until the daemon has read the finished call, which decides what its card holds. One that
       * failed to is a result too: then the chat keeps every answer.
       */
      async callRead(sessionId: string) {
        using ledger = labDatabase(database);
        const unread = ledger.query<unknown, [string]>(
          "SELECT 1 FROM call_records WHERE voice_session_id = ? AND brief IS NULL",
        );
        await unlessLate(
          until("the brief of the call", 45_000, () => !unread.get(sessionId) || undefined),
          undefined,
        );
      },
      /**
       * Waits until the daemon has done what it does by itself after a call, and says whether it has.
       * `cardsUp` is how many cards waited for the owner as the call ended.
       */
      settled: (call: { sessionId: string; cardsUp: number }, ms: number) =>
        settledIn(home, database, call, ms),
      requestsAndCalls: (sessionId: string) => requestsAndCalls(database, sessionId),
      /** Waits until what a session held stands saved, and says whether it did. */
      memorySettled: (sessionId: string) => memorySavedIn(database, sessionId),
      /** What a later conversation can find of those so far. */
      async savedMemories(): Promise<Saved[]> {
        const notes = await Promise.all(
          Object.entries(written).map(async ([note, text]) => {
            const now = await labTextIfThere(home, join("vault", NOTES[note as Note]));
            return [text, now ?? ""] as const;
          }),
        );
        using ledger = labDatabase(database);
        return [...memory.saved(), ...keptBeside(ledger, notes)];
      },

      /** The owner long-presses on the call to share what is on the phone's screen. */
      showScreen(text: string) {
        if (!shareScreen) throw new Error("A screen is shared during a call");
        screensShown.push(Date.now());
        shareScreen(text);
      },
      /** How often the screen was shared and then read, since a moment. */
      screenUse(since: number) {
        const after = (times: readonly number[]) => times.filter((at) => at >= since).length;
        return { shared: after(screensShown), read: after(screenReads) };
      },
      modelsUsed,
      /** Which models answered for her since a moment, their tokens, and why any answer failed. */
      brain(since: number) {
        using ledger = labDatabase(database);
        return brainRecord(ledger, since);
      },
      /** The tools her own runs called in a session, in order. */
      toolCalls(sessionId: string) {
        using ledger = labDatabase(database);
        return ledger
          .query<{ payload: string }, [string]>(
            "SELECT payload FROM brain_transcript_entries WHERE voice_session_id = ? AND kind = 'message' ORDER BY thread_generation, sequence",
          )
          .all(sessionId)
          .flatMap(({ payload }) => {
            const { message } = JSON.parse(payload) as {
              // A thread that carries on from another begins with entries of other kinds.
              message?: { content?: string | { type: string; name?: string }[] };
            };
            return Array.isArray(message?.content)
              ? message.content.flatMap(({ type, name }) => (type === "toolCall" ? name! : []))
              : [];
          });
      },

      /** The tools that she and her workers called since a moment, in order. */
      callsSince(since: number) {
        using ledger = labDatabase(database);
        return ledger
          .query<{ name: string; input: string; output: string | null }, [string]>(`
            SELECT part.value ->> '$.name' AS name, part.value ->> '$.arguments' AS input,
              (SELECT group_concat(given.value ->> '$.text', char(10))
                FROM brain_transcript_entries AS result, json_each(result.payload, '$.message.content') AS given
                WHERE result.voice_session_id = entry.voice_session_id
                  AND result.thread_generation = entry.thread_generation AND result.kind = 'message'
                  AND result.payload ->> '$.message.toolCallId' = part.value ->> '$.id') AS output
            FROM brain_transcript_entries AS entry, json_each(
              iif(json_type(entry.payload, '$.message.content') = 'array', entry.payload, '{}'),
              '$.message.content'
            ) AS part
            WHERE entry.kind = 'message' AND entry.committed_at >= ?
              AND part.value ->> '$.type' = 'toolCall'
            ORDER BY entry.committed_at
          `)
          .all(new Date(since).toISOString());
      },
      /** The owner types to her, with no call up. */
      chat: openChat,
      async turnOffOwnWriting() {
        const path = "/v1/settings/own-writing";
        const { revision: expectedRevision } = await request<{ revision: number }>(path, "GET");
        await request(path, "PUT", { expectedRevision, enabled: false });
      },

      /**
       * Sets her to work from the computer and does not wait, so that the work can still be running
       * when the owner calls.
       */
      async startOnComputer(text: string) {
        const chat = await openChat("computer");
        const from = Date.now();
        atComputer = chat
          .send({ text })
          .then(
            ({ outcome, taskId }) => ({ outcome, lane: laneOf(taskId) }),
            (error: unknown) => ({ outcome: String(error) }),
          )
          .then((ended) => {
            const models = modelsUsed(chat.sessionId, from);
            return Object.assign(ended, { text, from, to: Date.now(), models });
          })
          .finally(() => chat.close());
      },
      /** What was started on the computer, once it has ended. */
      computerIdle: () => atComputer,

      /** Call her from the phone and put the simulated caller on the line. */
      async call(caller: LabCaller) {
        // The daemon knows the phone line by the ID that its bridge gives each call.
        const sessionId: string = `${caller.other ? "phone-line-" : ""}${crypto.randomUUID()}`;
        const context = await browser.newContext();
        const page: Page = await context.newPage();
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => pageErrors.push(String(error)));
        await page.goto(pages.url.href);
        await page.addScriptTag({ content: script });

        const { other } = caller;
        const phoneCall = other && {
          sessionChannel: "phone_call",
          callDirection: other.direction,
          ...(other.number && { callerNumber: other.number }),
          ...(other.errand && { outboundBrief: other.errand }),
        };
        const bearer = other ? token : credential;
        /** Only the phone app gives a call an ID of its own. */
        const voiceCallId: string | undefined = other ? undefined : crypto.randomUUID();
        const phone = await connectApp(
          sessionId,
          phoneCall ?? {
            voiceCallId,
            callCalendar: 1,
            ...(caller.screen && cards),
            ...(caller.camera && { phoneActions: 1, photoActions: 1 }),
            callDevice: { kind: "phone", name: "Lab phone", timeZone: zone },
          },
          other ? "computer" : "phone",
        );
        const { socket, control } = phone;
        const epoch = phone.identity.connectionEpoch;
        await phone.awaited(
          "the call to be ready",
          (message) =>
            (message.type === "event" && message.event.type === "SessionReady") || undefined,
        );
        if (!other && phone.session.callCalendar !== 1)
          throw new Error("The daemon did not ask for the device calendar");
        // On the phone line somebody else than in the owner's app can answer, by their first name.
        const persona =
          other && phoneLinePersonaId
            ? loadBundledPersonas().get(phoneLinePersonaId)
            : (phone.session.persona as { displayName?: string } | undefined);
        const assistantName = persona?.displayName?.replace(" (Public)", "") ?? "Kate";
        shareCalendar = () =>
          socket.send(
            JSON.stringify({
              type: "call.calendar",
              sessionId,
              connectionEpoch: epoch,
              events: shared ? calendarSnapshot(zone, calendar) : [],
              ...(!shared && { shared }),
            }),
          );
        if (!other) shareCalendar();
        // The phone keeps the text of its screen until the daemon asks for it.
        let screen: { captureId: string; text: string } | undefined;
        const frame = (type: string, captureId: string) => ({
          type,
          sessionId,
          connectionEpoch: epoch,
          captureId,
        });
        shareScreen = (text) => {
          screen = { captureId: crypto.randomUUID(), text };
          socket.send(JSON.stringify(frame("android.screen.offer", screen.captureId)));
        };
        socket.addEventListener("message", ({ data }) => {
          const message = JSON.parse(String(data)) as Record<string, unknown>;
          if (message.type !== "android.screen.read" || message.captureId !== screen?.captureId)
            return;
          screenReads.push(Date.now());
          socket.send(
            JSON.stringify({
              ...frame("android.screen.result", screen!.captureId),
              requestId: message.requestId,
              text: screen!.text,
            }),
          );
        });
        const { camera, ...partner } = caller;
        const tell = (message: object) =>
          socket.send(JSON.stringify({ sessionId, connectionEpoch: epoch, ...message }));
        const live =
          camera &&
          labCamera({
            url: `${origin}/v1/sessions/${sessionId}/camera`,
            headers: { ...headersOf("phone"), "x-connection-epoch": String(epoch) },
            live: camera.live,
          });
        const act = async (action: { kind: string }) => {
          if (!camera || !live || !isPhotoKind(action.kind))
            throw new Error("The phone of this lab has only a camera");
          const asked = action as PhotoAction;
          if (asked.kind === "use_camera" && asked.camera === "off") await live.off();
          else if (asked.kind === "use_camera" || asked.kind === "take_photo") await live.on();
          return camera.act(asked, tell);
        };
        if (camera)
          socket.addEventListener("message", async ({ data }) => {
            const { type, requestId, action } = JSON.parse(String(data));
            if (type !== "phone.action") return;
            const result = await act(action).catch((error: unknown) => ({
              status: "unavailable",
              message: String(error),
            }));
            tell({ type: "phone.result", requestId, result });
          });
        pendingCard = phone.newestCard;

        await labWrite(home, "opening.json", JSON.stringify(caller.opening ?? []));
        const startedAt = Date.now();
        const { answerSdp, providerSessionId } = await request<{
          answerSdp: string;
          providerSessionId: string;
        }>(
          "/v1/openai/calls",
          "POST",
          {
            sessionId,
            connectionEpoch: epoch,
            voiceCallId,
            ...phoneCall,
            sdp: await page.evaluate(() => window.deviceCall!.offer()),
          },
          bearer,
        );
        await page.evaluate((sdp) => window.deviceCall!.answer(sdp), answerSdp);
        await until("her voice to arrive", 30_000, async () =>
          (await page.evaluate(() => Boolean(window.overseerSyntheticMic?.heard)))
            ? true
            : undefined,
        );
        await startPartner(page, { ...partner, assistantName }, apiKey, rehearsal?.url("caller"));
        await until(
          "the caller to join",
          15_000,
          async () =>
            (await page.evaluate<boolean>('window.__partnerEvents.readyState === "open"')) ||
            undefined,
        );

        const evidenceNow = () => page.evaluate<DeviceCallEvidence>("window.deviceCall.evidence()");
        /** What the caller was last given a motive for. One given twice counts from the first. */
        let motive = { at: startedAt, content: "" };
        cardMayCome = async (since) => {
          const pageNow = await evidenceNow();
          const entries = await readDiagnostics<LogEntry & { seq: number }>(home);
          const about = { sessionId, page: pageNow, told: motive.at, since };
          // While she writes she is not done.
          return glance(database, (ledger) => mayBringCard(ledger, entries, about)) ?? true;
        };
        /** Reaches only the simulated caller. `commentary` also has her speak. */
        const tellCaller = async (kind: "instructions" | "commentary", content: string) => {
          if (content !== motive.content) motive = { at: Date.now(), content };
          const event = {
            type: `session.${kind}.append`,
            event_id: crypto.randomUUID(),
            delegation_id: null,
            content,
          };
          await page.evaluate(
            `window.__partnerEvents.send(${JSON.stringify(JSON.stringify(event))})`,
          );
        };
        return {
          sessionId,
          providerSessionId,
          startedAt,
          assistantName,
          control,
          pageErrors,
          tapped: phone.tapped,
          evidence: evidenceNow,
          tellCaller,
          /** The owner types into the app while the call is up. It does not wait for her answer. */
          type(text: string) {
            const taskId: string = crypto.randomUUID();
            socket.send(
              JSON.stringify(
                phone.envelope(
                  phone.identity,
                  "TaskSteer",
                  { instruction: text, attachmentIds: [] },
                  taskId,
                ),
              ),
            );
            return taskId;
          },
          async muteCaller(muted: boolean) {
            if (rehearsal) rehearsal.callerMuted = muted;
            await page.evaluate((value) => window.deviceCall!.muteCaller(value), muted);
          },
          async hangUp() {
            shareCalendar = undefined;
            shareScreen = undefined;
            pendingCard = undefined;
            cardMayCome = undefined;
            // She may have ended the call already, and with it the camera.
            await live?.off().catch(() => undefined);
            await page.evaluate("window.__partner?.close()");
            const last = await evidenceNow();
            // The apps close their media first, so the provider can end the call before the daemon does.
            await page.evaluate(() => window.deviceCall!.close());
            await request(
              "/v1/openai/calls",
              "DELETE",
              { sessionId, connectionEpoch: epoch, voiceCallId, providerSessionId },
              bearer,
            );
            socket.close();
            await context.close();
            return last;
          },
        };
      },
    };
  } catch (error) {
    await close().catch(console.error);
    throw error;
  }
}
