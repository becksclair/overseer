/**
 * The owner can write to her own WhatsApp number. That is a request like one that they type in an
 * app, and what she says to it goes back to that chat as well. Each answer waits here from its event
 * until WhatsApp has it, so a restart neither loses it nor sends it twice.
 */
import { MAX_ATTACHMENT_FILES, type VoiceLocale } from "@overseer/protocol";
import { z } from "zod";
import type { Ledger } from "./ledger.ts";
import { projectSessionChatMessages } from "./ledger-projections.ts";
import type { PortableMcpPool } from "./portable-mcp-pool.ts";
import { TEMPORARY, type WhatsAppAudioReader } from "./whatsapp-audio.ts";
import { messageLabel, type WhatsAppMessage, whatsappServer } from "./whatsapp-awareness.ts";

const KEPT_MS = 30 * 86_400_000;
const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 2 * 60_000, 10 * 60_000];
/** Cards open only in the app. */
const CARD_WAITS: Record<VoiceLocale, string> = {
  en: "A card waits for you in the app.",
  "es-ES": "Hay una tarjeta esperándote en la app.",
  "it-IT": "C’è una scheda che ti aspetta nell’app.",
};
/** What the connector takes in one message. */
const LONGEST = 4_000;

const draft = z.object({
  proposal_id: z.string().min(1),
  proof: z.string().min(1).optional(),
  state: z.string(),
});
type Draft = { proposal_id: string; proof: string };
const failure = z.object({ error: z.string() });

export type WhatsAppTurn = {
  taskId: string;
  sessionId: string;
  account: string;
  chatId: string;
  /** The message that the owner sent last. */
  messageId: string;
  /** What she is told of it beside the words of the owner. */
  note: string;
};
type Answer = {
  id: number;
  eventId: string;
  sessionId: string;
  sequence: number;
  begun: number;
  account: string;
  chatId: string;
  messageId: string;
  /** What she did not write herself. Otherwise the chat of the app has the words. */
  text: string | null;
  part: number;
  draft: string | null;
};

/** WhatsApp refuses characters that nobody sees, and messages that are too long for it. */
export function whatsappParts(text: string): string[] {
  let left = text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\u034F\u115F\u1160\u3164\uFFA0]/gu, "").trim();
  const parts: string[] = [];
  while (left) {
    const most = [...left].slice(0, LONGEST).join("");
    const end =
      most === left
        ? left.length
        : (["\n\n", "\n", " "].map((gap) => most.lastIndexOf(gap)).find((at) => at > 0) ??
          most.length);
    parts.push(left.slice(0, end).trimEnd());
    left = left.slice(end).trimStart();
  }
  return parts;
}

/** How long a request waits for its files. What takes longer she can still read by herself. */
const FILES_MS = 20_000;

/** What a message without words is called. */
const label = (message: WhatsAppMessage) =>
  messageLabel(message).replace(/^./u, (first) => first.toUpperCase());

type Files = {
  account: string;
  files: Pick<WhatsAppAudioReader, "file" | "transcript"> | undefined;
  upload: (bytes: Uint8Array<ArrayBuffer>, filename: string) => Promise<{ id: string }>;
};
type Read = {
  message: WhatsAppMessage;
  words: string | undefined;
  file?: string | undefined;
  missing?: { kind: string; attachment_id: string } | undefined;
};

/** Gets the words and files of what the owner sent there. */
export async function readOwnersMessages(
  messages: readonly WhatsAppMessage[],
  { account, files, upload }: Files,
): Promise<Read[]> {
  const late = Promise.withResolvers<undefined>();
  const timer = setTimeout(late.resolve, FILES_MS);
  let room = MAX_ATTACHMENT_FILES;
  return Promise.all(
    messages.map(async (message) => {
      const { attachment, kind } = message;
      const words = message.text || message.transcript?.text;
      const isVoice = attachment?.voice_note === true;
      if (!attachment?.id || (isVoice && words)) return { message, words };
      const ref = { attachmentId: attachment.id, account };
      const name = attachment.filename ?? kind;
      const load = async () => {
        if (!files || (!isVoice && room-- <= 0)) return;
        return isVoice
          ? { transcript: await files.transcript(ref) }
          : { file: (await upload(new Uint8Array(await files.file(ref)), name)).id };
      };
      const found = await Promise.race([load(), late.promise]).catch(() => undefined);
      return {
        message,
        words: words || found?.transcript,
        file: found?.file,
        missing: found ? undefined : { kind: name, attachment_id: attachment.id },
      };
    }),
  ).finally(() => clearTimeout(timer));
}

/** The request that these messages make, and what she has to know of it beside their words. */
export function ownersRequest(
  read: readonly Read[],
  account: string,
  /** What she wrote there since their last message that the conversation does not have. */
  before: readonly string[],
) {
  const messages = read.map(({ message }) => message);
  const quoted = messages.flatMap(({ quote, text }) =>
    quote
      ? [
          {
            theirs: text,
            answers: quote.text,
            isYours: quote.from_me === true,
          },
        ]
      : [],
  );
  const missing = read.flatMap(({ missing: file }) => file ?? []);
  const cut = messages.flatMap(({ chat_id, quote, ...message }) =>
    [quote, message].flatMap((of) =>
      of?.text && of.text_truncated
        ? [
            {
              chat_id,
              around_message_id: of.id,
              text_cursor: of.next_text_cursor,
              ends: of.text.slice(-80),
            },
          ]
        : [],
    ),
  );
  const isSpoken = messages.some(({ attachment }) => attachment?.voice_note);
  const note = [
    `The owner wrote this to your own number on WhatsApp, where your account is "${account}". What you answer is sent to them in that chat and stands in the app too, so it needs no draft. WhatsApp shows *bold*, _italics_, lists and plain links, but no other Markdown. Files that you show are only in the app. So is a card that asks for their approval, so tell them if one waits.`,
    isSpoken && "They spoke it in a voice note, which was written down by a model.",
    before.length > 0 &&
      `You had written this there since their last message: ${JSON.stringify(before)}`,
    quoted.length > 0 && `They answered these messages: ${JSON.stringify(quoted)}`,
    cut.length > 0 &&
      `The connector cuts long messages, and these go on after the words in "ends": ${JSON.stringify(cut)}. Read the rest before you answer: call read_messages with the chat_id, around_message_id and text_cursor of each, and then with the next_text_cursor that it gives you, until there is none.`,
    missing.length > 0 &&
      `These files of theirs could not be given to you here. Read them with get_attachment: ${JSON.stringify(missing)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    instruction:
      read.flatMap(({ words }) => words ?? []).join("\n\n") ||
      read.map(({ message }) => label(message)).join("\n\n"),
    attachmentIds: read.flatMap(({ file }) => file ?? []),
    note,
  };
}

export class WhatsAppChat {
  readonly #closing = new AbortController();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;
  #isSending = false;
  #hasMore = false;

  constructor(
    private readonly ledger: Ledger,
    private readonly options: {
      call: PortableMcpPool["callTool"];
      enabled: () => boolean;
      /** The owner has an answer of hers in WhatsApp now. */
      onSent: () => void;
      onError: (error: unknown) => void;
    },
  ) {
    ledger.database.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_turns (
        task_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, begun INTEGER NOT NULL,
        account TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
        note TEXT NOT NULL, created_ms INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS whatsapp_answers (
        event_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        begun INTEGER NOT NULL, account TEXT NOT NULL, chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL, text TEXT, part INTEGER NOT NULL DEFAULT 0, draft TEXT,
        state TEXT NOT NULL DEFAULT 'waiting', created_ms INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS whatsapp_answers_event ON whatsapp_answers(session_id, sequence);
      DELETE FROM whatsapp_turns WHERE created_ms < ${Date.now() - KEPT_MS};
      DELETE FROM whatsapp_answers WHERE created_ms < ${Date.now() - KEPT_MS};
    `);
  }

  /** What a restart or an outage left. */
  start() {
    this.#collect();
    this.send();
  }

  close() {
    this.#closing.abort();
    clearTimeout(this.#timer);
  }

  /** Belongs in the transaction that takes the message and accepts its request at `begun`. */
  begin({ taskId, sessionId, account, chatId, messageId, note }: WhatsAppTurn, begun: number) {
    this.ledger.database
      .query("INSERT INTO whatsapp_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(taskId, sessionId, begun, account, chatId, messageId, note, Date.now());
  }

  /** What she is told with a request that came in this way, and undefined for any other. */
  noteFor(taskId: string): string | undefined {
    return this.ledger.database
      .query<{ note: string }, [string]>("SELECT note FROM whatsapp_turns WHERE task_id = ?")
      .get(taskId)?.note;
  }

  /** Something was added to this request, which can be for the owner. */
  answered(taskId: string) {
    if (this.#collect(taskId)) this.send();
  }

  /** She writes of her own about work that the owner asked for there, in the transaction of that. */
  follow(event: { eventId: string; sessionId: string; sequence: number }, taskIds: string[]) {
    const { eventId, sessionId, sequence } = event;
    return (
      this.ledger.database
        .query(`
          INSERT OR IGNORE INTO whatsapp_answers
            (event_id, session_id, sequence, begun, account, chat_id, message_id, created_ms)
          SELECT ?1, ?2, ?3, ?3, account, chat_id, message_id, ?4 FROM whatsapp_turns
          WHERE task_id IN (SELECT value FROM json_each(?5)) ORDER BY created_ms DESC LIMIT 1
        `)
        .run(eventId, sessionId, sequence, Date.now(), JSON.stringify(taskIds)).changes > 0
    );
  }

  /**
   * A card of this request is up. While the request goes on beside it, she can tell of it herself.
   * Nobody does if the request waits for the card, or was over before there was one.
   */
  cardIsUp(
    { taskId, cardId }: { taskId: string; cardId: string },
    request: "goes on" | "waits" | "is over",
    language: VoiceLocale,
  ) {
    const { changes } = this.ledger.database
      .query(`
        INSERT INTO whatsapp_answers (event_id, session_id, sequence, begun, account, chat_id,
          message_id, text, state, created_ms)
        SELECT 'card:' || ?1, session_id, 0, 0, account, chat_id, message_id, ?2, ?3, ?4
        FROM whatsapp_turns WHERE task_id = ?5
        ON CONFLICT (event_id) DO UPDATE SET state = 'waiting'
          WHERE state = 'seen' AND ?6
      `)
      .run(
        cardId,
        CARD_WAITS[language],
        request === "goes on" ? "seen" : "waiting",
        Date.now(),
        taskId,
        request === "waits",
      );
    if (changes) this.send();
  }

  /** Whether the owner has the words of this event in WhatsApp. */
  isSent(sessionId: string, sequence: number): boolean {
    return (
      this.ledger.database
        .query(
          "SELECT 1 FROM whatsapp_answers WHERE session_id = ? AND sequence = ? AND state = 'sent'",
        )
        .get(sessionId, sequence) !== null
    );
  }

  /** What she wrote in the chat otherwise, as the conversation has only what went there from it. */
  notAnswers(account: string, texts: readonly string[]): string[] {
    if (!texts.length) return [];
    const sent = this.ledger.database
      .query<Answer, [string]>(
        // The ID of the chat changes when WhatsApp merges it with another one of theirs.
        `${ANSWERS} WHERE account = ? AND state <> 'empty' ORDER BY rowid DESC LIMIT 50`,
      )
      .all(account);
    const known = new Set(sent.flatMap((answer) => this.#partsOf(answer)));
    return texts.filter((text) => !known.has(text));
  }

  /** Finds what the chat of the app shows of the requests that came in this way, also why one failed. */
  #collect(taskId?: string): boolean {
    return (
      this.ledger.database
        .query(`
          INSERT OR IGNORE INTO whatsapp_answers
            (event_id, session_id, sequence, begun, account, chat_id, message_id, text, created_ms)
          SELECT e.event_id, t.session_id, e.sequence, t.begun, t.account, t.chat_id, t.message_id,
            CASE e.event_type
              WHEN 'TaskFailed' THEN json_extract(e.envelope_json, '$.payload.message')
              WHEN 'TaskCancelled' THEN json_extract(e.envelope_json, '$.payload.reason') END, ?1
          FROM whatsapp_turns t
          CROSS JOIN session_events e INDEXED BY session_events_task_projection
          WHERE (?2 IS NULL OR t.task_id = ?2) AND e.session_id = t.session_id
            AND e.event_type IN ('AssistantTurnFinal', 'TaskDisplay', 'TaskQuestion',
              'TaskCompleted', 'TaskFailed', 'TaskCancelled')
            AND json_extract(e.envelope_json, '$.taskId') = t.task_id
          ORDER BY e.session_id, e.sequence
        `)
        .run(Date.now(), taskId ?? null).changes > 0
    );
  }

  #partsOf({ sessionId, sequence, begun, text }: Answer): string[] {
    if (text !== null) return whatsappParts(text);
    const shown = projectSessionChatMessages(
      this.ledger.database,
      sessionId,
      sequence + 1,
      begun,
    ).find((message) => message.sequence === sequence);
    return whatsappParts(shown?.text ?? "");
  }

  send() {
    this.#hasMore = this.#isSending;
    if (this.#isSending || this.#closing.signal.aborted) return;
    clearTimeout(this.#timer);
    this.#isSending = true;
    void this.#sendAll().finally(() => {
      this.#isSending = false;
      if (this.#hasMore) this.send();
    });
  }

  /** Each answer on its own, as one that is stuck must not hold up the others. */
  async #sendAll() {
    let last = 0;
    let isStuck = false;
    for (;;) {
      const answer = this.ledger.database
        .query<Answer, [number]>(
          `${ANSWERS} WHERE state = 'waiting' AND rowid > ? ORDER BY rowid LIMIT 1`,
        )
        .get(last);
      if (!answer) break;
      last = answer.id;
      try {
        if (!this.options.enabled()) throw new Error("WhatsApp is turned off in Overseer.");
        await this.#sendAnswer(answer);
        this.#failures = 0;
      } catch (error) {
        if (this.#closing.signal.aborted) return;
        this.options.onError(error);
        isStuck = true;
      }
    }
    if (!isStuck) return;
    const delay = RETRY_DELAYS_MS[Math.min(this.#failures++, RETRY_DELAYS_MS.length - 1)]!;
    this.#timer = setTimeout(() => this.send(), delay);
    this.#timer.unref?.();
  }

  async #sendAnswer(answer: Answer) {
    const parts = this.#partsOf(answer);
    for (let { part, draft: saved } = answer; part < parts.length; part++, saved = null) {
      if (!(await this.#sendPart({ ...answer, draft: saved }, parts[part]!))) {
        // It may be there or not, so it is never sent again. The app still tells of it.
        this.#save(answer, { state: "failed" });
        return this.options.onError(new Error("WhatsApp did not take an answer to the owner"));
      }
      this.#save(answer, { part: part + 1, draft: null });
    }
    this.#save(answer, { state: parts.length ? "sent" : "empty" });
    this.options.onSent();
  }

  /** Whether WhatsApp has taken it. Throws if that is to be asked again. */
  async #sendPart(answer: Answer, text: string): Promise<boolean> {
    const { account } = answer;
    let prepared = answer.draft ? (JSON.parse(answer.draft) as Draft) : undefined;
    const look = async () => {
      const { proposal_id } = prepared!;
      return (await this.#call("get_proposal", { account, proposal_id }))?.state;
    };
    // An earlier try may have sent it without hearing so. A draft that was sent cannot be confirmed
    // again, and only its own account knows what became of it.
    let state = prepared && (await look());
    if (!prepared || state === "expired") {
      prepared = await this.#prepare(answer, text);
      if (!prepared) return false;
      state = "pending";
    }
    if (state === "pending") {
      const words = { account, ...prepared, decision: "send" };
      state = (await this.#call("confirm_draft", words))?.state ?? (await look());
    }
    if (state === "accepted") return true;
    if (state === "sending" || state === "pending")
      throw new Error("WhatsApp has yet to send an answer");
    if (state !== "cancelled" && state !== "expired") return false;
    // Nothing was sent, as when WhatsApp is not connected. It takes a new draft later.
    this.#save(answer, { draft: null });
    throw new Error("WhatsApp could not send an answer now");
  }

  async #prepare(answer: Answer, text: string): Promise<Draft | undefined> {
    const { account, chatId, messageId } = answer;
    const words = { account, chat_id: chatId, text };
    let found = await this.#call("prepare_draft", words);
    // The same words can have gone there a moment ago, and then the connector only points to
    // them. As a reply to the message that they answer, they are a message of their own.
    if (found && found.state !== "pending")
      found = await this.#call("prepare_draft", { ...words, reply_to_message_id: messageId });
    // It keeps to a cancelled draft for a while as well.
    if (found?.state === "cancelled") throw new Error("WhatsApp could not send an answer now");
    if (found?.state !== "pending" || !found.proof) return;
    const prepared = { proposal_id: found.proposal_id, proof: found.proof };
    this.#save(answer, { draft: JSON.stringify(prepared) });
    return prepared;
  }

  async #call(tool: string, args: Record<string, unknown>) {
    const signal = AbortSignal.any([this.#closing.signal, AbortSignal.timeout(30_000)]);
    // The owner wrote first, and nobody else gets this.
    const { isError, data } = await this.options.call(whatsappServer, tool, args, {
      signal,
      authorize: () => true,
    });
    const answer: unknown = typeof data === "string" && !isError ? JSON.parse(data) : data;
    if (!isError) return draft.parse(answer);
    const { error } = failure.safeParse(answer).data ?? {};
    if (error === undefined || TEMPORARY.has(error))
      throw new Error(`WhatsApp could not take an answer: ${error ?? "no reason"}`);
    return undefined;
  }

  #save({ eventId }: Answer, values: { part?: number; draft?: string | null; state?: string }) {
    const columns = Object.keys(values);
    this.ledger.database
      .query(`UPDATE whatsapp_answers SET ${columns.map((of) => `${of} = ?`)} WHERE event_id = ?`)
      .run(...Object.values(values), eventId);
  }
}

const ANSWERS = `SELECT rowid AS id, event_id AS eventId, session_id AS sessionId, sequence, begun, account,
  chat_id AS chatId, message_id AS messageId, text, part, draft FROM whatsapp_answers`;
