import { createHash } from "node:crypto";
import type { AmbientItem } from "./ambient-context.ts";
import { z } from "zod";
import {
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  type VoiceLocale,
  type WhatsAppAudio,
} from "@overseer/protocol";
import { ownerLanguage } from "./card-language.ts";
import type { Ledger } from "./ledger.ts";
import { ledgerHint } from "./ledger-hint.ts";
import { type Clock, clockIn } from "./owner-clock.ts";
import { accountOf, isBetweenUs } from "./whatsapp-accounts.ts";

export const whatsappServer = { plugin: "whatsapp-mcp", server: "whatsapp" };
export type WhatsAppRead = (
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

const id = z.string().min(1);
const time = z.iso.datetime({ offset: true });
export const whatsappMessageSchema = z.object({
  id,
  chat_id: id,
  time,
  from_me: z.boolean(),
  sender_name: z.string().optional(),
  quote: z
    .object({
      id: id.optional(),
      from_me: z.boolean().optional(),
      time: time.optional(),
      text: z.string().optional(),
      text_truncated: z.boolean().optional(),
      next_text_cursor: z.string().optional(),
    })
    .optional(),
  origin: z.string().optional(),
  send_outcome: z.string().optional(),
  deleted: z.boolean().optional(),
  text: z.string().nullish(),
  text_truncated: z.boolean().optional(),
  next_text_cursor: z.string().optional(),
  kind: z.string(),
  attachment: z
    .object({
      id: id.optional(),
      filename: z.string().optional(),
      mime_type: z.string().optional(),
      duration_seconds: z.number().nonnegative().optional(),
      voice_note: z.boolean().optional(),
    })
    .optional(),
  transcript: z.object({ text: z.string().optional(), status: z.string() }).optional(),
});
export type WhatsAppMessage = z.infer<typeof whatsappMessageSchema>;
type Message = WhatsAppMessage;
const chat = z.object({
  id,
  kind: z.string(),
  name: z.string(),
  is_self_chat: z.boolean().optional(),
  peer_account: z.string().nullish(),
  messages: z.array(whatsappMessageSchema).nullish(),
  signals: z.array(z.object({ reason: z.string(), message_id: id.optional() })).nullish(),
  missed_calls: z.array(z.object({ call_id: id, time, media: z.string() })).nullish(),
});
const page = z.object({
  chats: z.array(chat).nullable(),
  messages: z.array(whatsappMessageSchema).nullish(),
  next_cursor: id.nullish(),
});
const activity = z.object({
  chat_id: id,
  chat_kind: z.enum(["direct", "group", "self"]),
  kinds: z.array(z.string()),
  account: z.string().optional(),
  account_label: z.string().optional(),
});

export type WhatsAppUpdate = {
  // One delivery can reach several calls, each with its own persona.
  labels?: (language: VoiceLocale) => { title: string; summary: string };
  key: string;
  whatsappMessage?: { chatId: string; messageId: string; account?: string };
  attachment?: Message["attachment"] & { kind: string };
  whatsappAudio?: WhatsAppAudio;
  sentText?: string;
  quoted?: boolean;
  chatKey?: string;
  /** The owner wrote this to her, with what she had written there since their last message. */
  fromOwner?: { message: Message; before: string[] };
  time: string;
  title: string;
  summary: string;
  sentAt?: number;
  failed?: boolean;
};

function key(...parts: string[]) {
  return "wa-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** A chat has the same ID in both accounts. */
const keyIn = (account: string | undefined, ...parts: string[]) =>
  key(...(account ? [account] : []), ...parts);

/**
 * WhatsApp can merge two chats with one person, by their number and by their hidden ID, and then the
 * messages have the ID of the other chat. So her account does without it. The owner's keeps the keys
 * that earlier releases wrote.
 */
const messageKey = (account: string | undefined, chatId: string, messageId: string) =>
  account ? key(account, "message", messageId) : key(chatId, "message", messageId);

function oneLine(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
}

/** The playable audio on a message. Its transcript is filled in after the item is saved. */
export function messageAudio(m: Message): WhatsAppAudio | undefined {
  const file = m.attachment;
  if (m.kind !== "audio" || !file?.id) return undefined;
  return {
    attachmentId: file.id,
    ...(file.duration_seconds !== undefined && { seconds: file.duration_seconds }),
    ...(file.voice_note && { transcript: { status: "pending" as const } }),
  };
}

export function messageLabel(m: Message, locale: VoiceLocale = "en"): string {
  const words = TEXTS[locale];
  if (m.kind === "audio") return m.attachment?.voice_note ? words.voice : "Audio";
  if (locale === "en") return m.kind;
  const labels: Record<string, string> = words.media;
  return Object.hasOwn(labels, m.kind) ? labels[m.kind]! : words.message;
}

/** An account other than the owner's own, as a call names it and as the owner reads it. */
type Account = { id: string; label: string } | undefined;
const titleOf = (account: Account, name: string) =>
  ["WhatsApp", ...(account ? [oneLine(account.label)] : []), name].join(" · ");

function describe(
  c: z.infer<typeof chat>,
  m: Message,
  locale: VoiceLocale,
  account?: Account,
): WhatsAppUpdate {
  const name = oneLine(c.name);
  const sender = c.kind === "group" ? oneLine(m.sender_name ?? "") : "";
  const labels = (language: VoiceLocale) => {
    const text =
      oneLine(m.text || m.transcript?.text || messageLabel(m, language)) || TEXTS[language].message;
    return {
      title: titleOf(account, name || TEXTS[language].contact),
      summary: sender ? sender + " · " + text : text,
    };
  };
  return {
    ...labels(locale),
    ...(!name || !(m.text || m.transcript?.text)?.trim() ? { labels } : {}),
    key: messageKey(account?.id, c.id, m.id),
    whatsappMessage: {
      chatId: c.id,
      messageId: m.id,
      ...(account && { account: account.id }),
    },
    ...(m.attachment && { attachment: { ...m.attachment, kind: m.kind } }),
    whatsappAudio: messageAudio(m),
    time: m.time,
  };
}

async function* pages(
  read: WhatsAppRead,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    signal.throwIfAborted();
    const raw = await read(tool, { ...args, ...(cursor && { cursor }) }, signal);
    const result = page.safeParse(typeof raw === "string" ? JSON.parse(raw) : raw);
    if (!result.success) throw new Error("Unexpected WhatsApp response shape");
    yield result.data;
    cursor = result.data.next_cursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error("WhatsApp repeated a page cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
}

// A group signal can come with unrelated adjacent messages. Only the exact triggering
// message may cross into the inbox, the foreground operator or the voice model.
async function inbox(
  read: WhatsAppRead,
  actionable: boolean,
  signal: AbortSignal,
  locale: VoiceLocale,
  chatId?: string,
  account?: Account,
) {
  const updates: WhatsAppUpdate[] = [];
  const args = {
    ...(actionable && { actionable: true, include_groups: true }),
    ...(chatId && { chat_id: chatId }),
    ...(account && { account: account.id }),
  };
  for await (const p of pages(read, "get_unread_messages", args, signal)) {
    for (const c of p.chats ?? []) {
      if ((chatId && c.id !== chatId) || c.is_self_chat || !["direct", "group"].includes(c.kind))
        continue;
      const group = c.kind === "group";
      if ((group && !actionable) || (chatId && actionable && !group)) continue;
      // What she wrote to the owner is no news to them or to her.
      if (!account && isBetweenUs(undefined, c)) continue;
      if (!chatId || actionable)
        for (const m of c.messages ?? []) {
          if (m.chat_id !== c.id || m.from_me || m.deleted) continue;
          if (
            actionable &&
            !c.signals?.some(
              (s) =>
                s.message_id === m.id &&
                s.reason === (group ? "possible_mention" : "waiting_for_reply"),
            )
          )
            continue;
          updates.push(describe(c, m, locale, account));
        }
      if (!group && !actionable)
        for (const call of c.missed_calls ?? []) {
          const labels = (language: VoiceLocale) => ({
            title: titleOf(account, oneLine(c.name)),
            summary: TEXTS[language].missed(oneLine(call.media)),
          });
          updates.push({
            key: keyIn(account?.id, c.id, "call", call.call_id),
            time: call.time,
            labels,
            ...labels(locale),
          });
        }
    }
  }
  return updates;
}

/** A message as the voice model reads it. An edit or a finished transcript changes its version. */
export const whatsappText = (u: WhatsAppUpdate) => u.title + " · " + u.summary;

export const whatsappItem = (
  u: WhatsAppUpdate,
  clock: Clock,
  actionable = false,
  locale: VoiceLocale = "en",
): AmbientItem => ({
  key: u.key,
  text:
    (actionable ? TEXTS[locale].reply : "") + [clock.full(u.time), u.title, u.summary].join(" · "),
  version: u.key + "\n" + u.summary,
});

export async function whatsappUnread(
  read: WhatsAppRead,
  timeZone: string | undefined,
  onError?: (error: unknown) => void,
  onReady?: (items: AmbientItem[]) => void,
  locale: VoiceLocale = "en",
) {
  const signal = AbortSignal.timeout(20_000);
  const load = async (actionable: boolean) => {
    try {
      return await inbox(read, actionable, signal, locale);
    } catch (error) {
      if (signal.aborted) throw error;
      await Bun.sleep(250);
      return inbox(read, actionable, signal, locale);
    }
  };
  const facts = new Map<string, AmbientItem>();
  const clock = clockIn(timeZone, false, locale);
  const publish = async (actionable: boolean) => {
    const updates = await load(actionable);
    for (const u of updates)
      if (actionable || !facts.has(u.key))
        facts.set(u.key, whatsappItem(u, clock, actionable, locale));
    if (updates.length) onReady?.([...facts.values()]);
  };
  const results = await Promise.allSettled([publish(false), publish(true)]);
  for (const result of results) if (result.status === "rejected") onError?.(result.reason);
  return {
    completed: results.every((r) => r.status === "fulfilled"),
    items: [...facts.values()],
  };
}

/** Whether the owner and she write to each other in the chat of an event, as it stands now. */
export async function isWhatsAppBetweenUs(
  read: WhatsAppRead,
  data: Record<string, unknown>,
  signal: AbortSignal,
): Promise<boolean> {
  const { chat_id, chat_kind } = data;
  if (chat_kind !== "direct" || typeof chat_id !== "string") return false;
  const account = accountOf(data);
  const args = { chat_id, limit: 1, ...(account && { account }) };
  const raw = await read("read_messages", args, signal);
  const { chats } = page.parse(typeof raw === "string" ? JSON.parse(raw) : raw);
  return chats?.length === 1 && isBetweenUs(account, chats[0]!);
}

/**
 * What is new in the chat of an event. Nothing at all if it is the chat where she and the owner
 * write to each other and there is nothing for her to answer.
 */
export async function whatsappUpdates(
  read: WhatsAppRead,
  data: unknown,
  timestamp: string,
  signal: AbortSignal,
  subscribedAt?: string,
  ledger?: Ledger,
  pending?: Map<string, { id: string; time: number; text: string }>,
): Promise<WhatsAppUpdate[] | undefined> {
  const locale = ledger ? ownerLanguage(ledger) : "en";
  const event = activity.parse(data);
  const chatId = event.chat_id;
  const accountId = accountOf(event);
  const account: Account =
    accountId === undefined
      ? undefined
      : { id: accountId, label: event.account_label || accountId };
  const inAccount = accountId && { account: accountId };
  if (event.chat_kind === "self") return [];
  // The webhook timestamp marks the end of coalescing or quiet hours. Read back
  // to subscription start within inbox retention, allowing second-resolution WhatsApp clocks.
  const start = Math.max(
    Date.parse(time.parse(timestamp)) - PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
    subscribedAt ? Math.floor(Date.parse(time.parse(subscribedAt)) / 1000) * 1000 : 0,
  );
  if (event.chat_kind === "group") {
    const mentions = await inbox(read, true, signal, locale, chatId, account);
    return mentions.filter((m) => Date.parse(m.time) >= start);
  }
  const updates: WhatsAppUpdate[] = [];
  if (event.kinds.includes("missed_call")) {
    const missed = await inbox(read, false, signal, locale, chatId, account);
    updates.push(...missed.filter((m) => Date.parse(m.time) >= start));
  }
  if (event.kinds.includes("message")) {
    const chatKey = keyIn(accountId, chatId);
    const previous = ledger?.database
      .query<{ last: number | null }, [string]>(
        "SELECT max(message_ms) AS last FROM whatsapp_deliveries WHERE chat_key=?",
      )
      .get(chatKey)?.last;
    const since = new Date(Math.max(start, (previous ?? 0) - 1000)).toISOString();
    const messages: Message[] = [];
    let direct: z.infer<typeof chat> | undefined;
    const collect = async (range: Record<string, string>) => {
      const args = { chat_id: chatId, ...range, ...inAccount };
      for await (const p of pages(read, "search_messages", args, signal)) {
        // A named search resolves a merged chat to its surviving ID. Self-chat pointers
        // can be labeled direct even when the returned chat is marked as self.
        if (p.chats?.length === 1) direct ??= p.chats[0];
        if (!direct) continue;
        if (direct.kind !== "direct" || direct.is_self_chat) return;
        const canonicalId = direct.id;
        messages.push(...(p.messages ?? []).filter((m) => m.chat_id === canonicalId));
      }
    };
    await collect({ since });
    // Chat pointers track observations, while searches use sender time. A burst can
    // include an older unread DM and a current message, even on a successful forward read.
    if (ledger && previous && Date.parse(since) > start && !direct?.is_self_chat) {
      const hasNew = messages.some(
        (m) =>
          !m.from_me &&
          !m.deleted &&
          !ledger.database
            .query("SELECT 1 FROM whatsapp_deliveries WHERE item_id=?")
            .get(messageKey(accountId, m.chat_id, m.id)),
      );
      if (!hasNew) await collect({ since: new Date(start).toISOString(), until: since });
      else {
        const earlier: Message[] = [];
        for await (const p of pages(
          read,
          "get_unread_messages",
          {
            chat_id: chatId,
            include_missed_calls: false,
            transcribe_voice_notes: false,
            ...inAccount,
          },
          signal,
        )) {
          for (const c of p.chats ?? []) {
            if (c.id !== direct?.id || c.kind !== "direct" || c.is_self_chat) continue;
            for (const m of c.messages ?? []) {
              if (
                m.chat_id === c.id &&
                !m.from_me &&
                Date.parse(m.time) < Date.parse(since) &&
                Date.parse(m.time) >= start
              )
                earlier.push(m);
            }
          }
        }
        messages.push(...earlier.toSorted((a, b) => Date.parse(b.time) - Date.parse(a.time)));
      }
    }
    if (!direct || direct.kind !== "direct" || direct.is_self_chat) return [];
    const isOurs = isBetweenUs(accountId, direct);
    if (isOurs && !accountId) return;
    const before: string[] = [];
    const sends = pending ?? new Map<string, { id: string; time: number; text: string }>();
    let sent = pending?.get(chatKey);
    for (const m of messages.toReversed()) {
      const at = Date.parse(m.time);
      if (m.from_me) {
        const outgoing =
          m.origin === "connector" && m.send_outcome === "accepted"
            ? { id: m.id, time: at, text: m.text ?? "" }
            : undefined;
        if (outgoing) sends.set(key(chatKey, m.id), outgoing);
        if (!sent || at >= sent.time) sent = outgoing;
        if (m.text) before.push(m.text);
      } else if (!m.deleted && at >= start) {
        const match = m.quote?.id
          ? m.quote.from_me
            ? sends.get(key(chatKey, m.quote.id))
            : undefined
          : sent;
        const candidate = match && match.time <= at ? match : undefined;
        const quoted = !!candidate && !!m.quote?.id;
        updates.push({
          ...describe(direct, m, locale, account),
          ...(isOurs && { fromOwner: { message: m, before: before.splice(0) } }),
          chatKey,
          sentAt: candidate?.time,
          sentText: candidate?.text,
          quoted,
        });
      }
    }
    if (sent) pending?.set(chatKey, sent);
    else pending?.delete(chatKey);
    if (isOurs && !updates.length) return;
  }
  return updates;
}

const TEXTS = {
  en: {
    voice: "Voice note",
    contact: "WhatsApp contact",
    message: "Message",
    reply: "May need a reply · ",
    missed: (media: string) => "Missed " + media + " call",
    media: {},
    title: "WhatsApp send failed",
    summary: "A message could not be sent. Check the draft before retrying.",
    lockScreen: "Open Overseer to review a WhatsApp update.",
  },
  "es-ES": {
    voice: "Nota de voz",
    contact: "Contacto de WhatsApp",
    message: "Mensaje",
    reply: "Puede que tengas que responder · ",
    missed: (media: string) => (media === "video" ? "Videollamada perdida" : "Llamada perdida"),
    media: {
      image: "Foto",
      photo: "Foto",
      video: "Vídeo",
      text: "Mensaje",
      document: "Documento",
      location: "Ubicación",
      contact: "Contacto",
      sticker: "Sticker",
      poll: "Encuesta",
    },
    title: "WhatsApp · No se ha podido enviar",
    summary: "No se ha podido enviar un mensaje. Revisa el borrador antes de volver a intentarlo.",
    lockScreen: "Abre Overseer para ver una novedad de WhatsApp.",
  },
  "it-IT": {
    voice: "Messaggio vocale",
    contact: "Contatto WhatsApp",
    message: "Messaggio",
    reply: "Forse c’è da rispondere · ",
    missed: (media: string) => (media === "video" ? "Videochiamata persa" : "Chiamata persa"),
    media: {
      image: "Foto",
      photo: "Foto",
      video: "Video",
      text: "Messaggio",
      document: "Documento",
      location: "Posizione",
      contact: "Contatto",
      sticker: "Adesivo",
      poll: "Sondaggio",
    },
    title: "WhatsApp · Invio non riuscito",
    summary: "Non è stato possibile inviare un messaggio. Controlla la bozza prima di riprovare.",
    lockScreen: "Apri Overseer per vedere una novità su WhatsApp.",
  },
} satisfies Record<VoiceLocale, unknown>;

export function whatsappFailure(
  proposal: string,
  timestamp: string,
  locale: VoiceLocale = "en",
): WhatsAppUpdate {
  return {
    key: key("failed", proposal),
    time: timestamp,
    failed: true,
    title: TEXTS[locale].title,
    summary: TEXTS[locale].summary,
    labels: (language) => ({ title: TEXTS[language].title, summary: TEXTS[language].summary }),
  };
}

export function whatsAppForCall(update: WhatsAppUpdate, language: VoiceLocale) {
  return update.labels ? { ...update, ...update.labels(language) } : update;
}

export function unseenWhatsApp(ledger: Ledger, updates: WhatsAppUpdate[]) {
  const delivered = ledger.database.query(
    "SELECT 1 FROM whatsapp_deliveries WHERE item_id=? AND expires_ms>?",
  );
  return updates.filter((u) => !delivered.get(u.key, Date.now()));
}

export function recordWhatsApp(
  ledger: Ledger,
  update: WhatsAppUpdate,
  priority: boolean,
  objective?: {
    take(update: WhatsAppUpdate, priority: boolean, expires: number): boolean;
  },
) {
  const now = Date.now();
  const { key: itemId, time: createdAt } = update;
  return ledger.database
    .transaction(() => {
      ledger.database.query("DELETE FROM whatsapp_deliveries WHERE expires_ms <= ?").run(now);
      const expires = now + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS;
      if (
        !ledger.database
          .query("INSERT OR IGNORE INTO whatsapp_deliveries VALUES (?, ?, ?, ?)")
          .run(itemId, update.chatKey ?? null, Date.parse(createdAt), expires).changes
      )
        return false;
      if (objective?.take(update, priority, expires)) return false;
      notifyWhatsApp(ledger, update, priority, expires);
      return true;
    })
    .immediate();
}

export function notifyWhatsApp(
  ledger: Ledger,
  update: WhatsAppUpdate,
  priority: boolean,
  expires: number,
) {
  const { key: itemId, time: createdAt } = update;
  const text = TEXTS[ownerLanguage(ledger)];
  const { title, summary } = update.failed ? text : update;
  ledger.phoneErrands.upsertInboxItem({
    itemId,
    kind: "whatsapp",
    whatsappMessage: update.whatsappMessage,
    whatsappAudio: update.whatsappAudio,
    priority: priority ? "high" : "normal",
    state: "unread",
    title: title.slice(0, 160).replace(/\p{Surrogate}/gu, "�"),
    summary:
      summary.length > 1200
        ? summary.slice(0, 1199).replace(/\p{Surrogate}/gu, "�") + "…"
        : summary,
    lockScreenSummary: text.lockScreen,
    actions: [],
    deepLink: "overseer://phone-inbox/" + itemId,
    createdAt,
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(expires).toISOString(),
    dedupeKey: itemId,
  });
}

export function startWhatsAppSubscriptions(
  ledger: Ledger,
  manager: Pick<
    import("./connector-event-manager.ts").ConnectorEventManager,
    "subscribe" | "isConfigured"
  >,
  plugins: Pick<import("./plugin-manager.ts").PluginManager, "onChange">,
) {
  if (!manager.isConfigured()) return () => {};
  const pending = new Set(["whatsapp.chat_activity", "whatsapp.send_failed"]);
  for (const row of ledger.database
    .query<{ event_name: string }, []>("SELECT event_name FROM whatsapp_subscription_defaults")
    .all())
    pending.delete(row.event_name);
  const controller = new AbortController();
  const { signal } = controller;
  const installed = ledgerHint(ledger.database, () =>
    Boolean(ledger.plugins.getInstallation(whatsappServer.plugin)?.enabled),
  );
  let running = false;
  async function seed() {
    if (running || !pending.size || signal.aborted || !installed()) return;
    running = true;
    try {
      for (const eventName of pending) {
        if (signal.aborted) return;
        const existing = ledger.connectorEvents
          .listSubscriptions(whatsappServer)
          .find((sub) => sub.eventName === eventName && !accountOf(sub.arguments));
        if (existing?.state === "pending") continue;
        if (!existing) {
          try {
            await manager.subscribe(
              {
                ...whatsappServer,
                eventName,
                arguments: eventName === "whatsapp.chat_activity" ? { include_groups: true } : {},
                hydrationMode: "read_only_summary",
                deliveryAction: "auto",
              },
              { signal },
            );
          } catch {
            if (!signal.aborted) console.warn("WhatsApp subscription pending", eventName);
            continue;
          }
        }
        if (signal.aborted) return;
        ledger.database
          .query("INSERT OR IGNORE INTO whatsapp_subscription_defaults VALUES (?)")
          .run(eventName);
        pending.delete(eventName);
      }
    } finally {
      running = false;
    }
  }
  const schedule = () =>
    void seed().catch(() => console.warn("Could not save WhatsApp subscription defaults"));
  const off = plugins.onChange(schedule);
  const timer = setInterval(schedule, 60000);
  timer.unref();
  schedule();
  return () => {
    controller.abort();
    off();
    clearInterval(timer);
  };
}
