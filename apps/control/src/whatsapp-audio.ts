import { ownerLanguage } from "./card-language.ts";
import { z } from "zod";
import type { PhoneInboxItem, WhatsAppAudio } from "@overseer/protocol";
import type { Ledger } from "./ledger.ts";
import type { PortableMcpCallOutcome } from "./portable-mcp-pool.ts";
import { messageAudio, messageLabel, whatsappMessageSchema } from "./whatsapp-awareness.ts";

type AttachmentCall = (
  tool: "get_attachment" | "read_messages",
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<PortableMcpCallOutcome>;

const CALL_TIMEOUT_MS = 30_000;
const TRANSCRIPT_TIMEOUT_MS = 3 * 60_000;
const DISABLED_CHECK_MS = 60_000;
const RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000];
const CACHED_FILES = 8;

/** Connector failures that can clear up without the owner changing anything. */
export const TEMPORARY = new Set([
  "busy",
  "internal_error",
  "job_expired",
  "media_unavailable",
  "rate_limited",
  "timeout",
  "unavailable",
]);

const failure = z.object({ error: z.string(), message: z.string().trim().min(1) });
const pendingJob = z.object({
  status: z.literal("pending"),
  job_id: z.string().min(1),
  retry_after_seconds: z.number().positive().max(30).optional(),
});
const messagePage = z.object({ messages: z.array(z.unknown()).nullable() });
const label = z.object({ account: z.string(), account_label: z.string() });

/** With several accounts, the connector names the one of a transcript in a line of its own. */
function withoutLabel({ data, text }: PortableMcpCallOutcome) {
  const given = label.safeParse(data);
  const line = given.success ? `\n${JSON.stringify(given.data)}` : "";
  return line && text.endsWith(line) ? text.slice(0, -line.length) : text;
}

class AttachmentError extends Error {
  constructor(
    readonly temporary: boolean,
    message: string,
  ) {
    super(message);
  }
}

/** An attachment, with its account unless that is the owner's own. */
type FileRef = { attachmentId: string; account?: string | undefined };
const argsOf = ({ attachmentId, account }: FileRef) => ({
  attachment_id: attachmentId,
  ...(account && { account }),
});

/** Fetches WhatsApp audio through the connector and fills in voice note transcripts. */
export class WhatsAppAudioReader {
  readonly #ledger: Ledger;
  readonly #call: AttachmentCall;
  readonly #enabled: () => boolean;
  readonly #onError?: (error: unknown) => void;
  readonly #retryDelays: readonly number[];
  readonly #closing = new AbortController();
  readonly #attempts = new Map<string, { failures: number; at: number }>();
  readonly #files = new Map<string, Buffer>();
  #download: Promise<unknown> = Promise.resolve();
  #off?: () => void;
  #timer?: ReturnType<typeof setTimeout>;
  #working = false;
  #again = false;

  constructor(options: {
    ledger: Ledger;
    call: AttachmentCall;
    enabled: () => boolean;
    onError?: (error: unknown) => void;
    retryDelaysMs?: readonly number[];
  }) {
    this.#ledger = options.ledger;
    this.#call = options.call;
    this.#enabled = options.enabled;
    this.#onError = options.onError;
    this.#retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  }

  /** Pending transcripts live in the inbox, so a restart picks up where the last run stopped. */
  start(): void {
    this.#off = this.#ledger.phoneErrands.onInboxChange(() => this.#wake());
    this.#wake();
  }

  close(): void {
    this.#off?.();
    clearTimeout(this.#timer);
    this.#closing.abort();
  }

  async read(itemId: string): Promise<Buffer> {
    const current = () => {
      const audio = this.#ledger.phoneErrands.getCurrentWhatsAppAudio(itemId);
      if (!audio) throw new Error("This audio is no longer in the inbox.");
      return audio;
    };
    const audio = current();
    if (!this.#enabled()) throw new Error("WhatsApp is turned off in Overseer.");
    const bytes = await this.file(audio);
    current();
    return bytes;
  }

  /** Any file of a message. */
  file(ref: FileRef): Promise<Buffer> {
    // The connector refuses more than two downloads at once.
    const next = this.#download.then(() => this.#file(ref));
    this.#download = next.catch(() => undefined);
    return next;
  }

  async #file(ref: FileRef): Promise<Buffer> {
    const key = JSON.stringify(argsOf(ref));
    const cached = this.#files.get(key);
    if (cached) return cached;
    const { file } = await this.#request("get_attachment", { ...argsOf(ref), format: "original" });
    if (!file?.length) throw new Error("WhatsApp did not return the file.");
    const bytes = Buffer.from(file);
    this.#files.set(key, bytes);
    if (this.#files.size > CACHED_FILES) this.#files.delete(this.#files.keys().next().value!);
    return bytes;
  }

  async #request(tool: "get_attachment" | "read_messages", args: Record<string, unknown>) {
    const signal = AbortSignal.any([this.#closing.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
    let outcome: PortableMcpCallOutcome;
    try {
      outcome = await this.#call(tool, args, signal);
    } catch (error) {
      if (!this.#closing.signal.aborted) this.#onError?.(error);
      throw new AttachmentError(true, "Could not reach WhatsApp.");
    }
    if (!outcome.isError) return outcome;
    const known = failure.safeParse(outcome.data);
    throw known.success
      ? new AttachmentError(TEMPORARY.has(known.data.error), known.data.message.slice(0, 300))
      : new AttachmentError(true, "WhatsApp could not read this audio.");
  }

  #wake(): void {
    if (this.#closing.signal.aborted) return;
    if (this.#working) {
      this.#again = true;
      return;
    }
    this.#working = true;
    this.#again = false;
    clearTimeout(this.#timer);
    void this.#work()
      .catch((error: unknown) => this.#onError?.(error))
      .finally(() => {
        this.#working = false;
        if (this.#again) this.#wake();
      });
  }

  async #work(): Promise<void> {
    while (!this.#closing.signal.aborted) {
      const items = this.#ledger.phoneErrands.listUntranscribedWhatsApp();
      const now = Date.now();
      const dueAt = (item: PhoneInboxItem) => this.#attempts.get(item.itemId)?.at ?? 0;
      const item = this.#enabled() ? items.find((candidate) => dueAt(candidate) <= now) : undefined;
      if (!item) {
        const wait = this.#enabled()
          ? Math.min(...items.map(dueAt)) - now
          : items.length
            ? DISABLED_CHECK_MS
            : Infinity;
        if (Number.isFinite(wait)) {
          this.#timer = setTimeout(() => this.#wake(), Math.max(0, wait));
          this.#timer.unref();
        }
        return;
      }
      await this.#transcribe(item);
    }
  }

  async #transcribe(item: PhoneInboxItem): Promise<void> {
    const store = this.#ledger.phoneErrands;
    let audio = item.whatsappAudio;
    try {
      if (!audio) {
        audio = await this.#findAudio(item);
        if (audio?.transcript?.status !== "pending") return;
      }
      const { account } = item.whatsappMessage ?? {};
      const text = await this.transcript({ attachmentId: audio.attachmentId, account });
      store.setWhatsAppAudio(item.itemId, { ...audio, transcript: { status: "complete", text } });
      this.#attempts.delete(item.itemId);
    } catch (error) {
      if (this.#closing.signal.aborted) return;
      const failures = (this.#attempts.get(item.itemId)?.failures ?? 0) + 1;
      const delay = this.#retryDelays[failures - 1];
      const known = error instanceof AttachmentError;
      if (!known) this.#onError?.(error);
      if (delay !== undefined && (!known || error.temporary)) {
        this.#attempts.set(item.itemId, { failures, at: Date.now() + delay });
        return;
      }
      this.#attempts.set(item.itemId, { failures, at: Infinity });
      if (audio)
        store.setWhatsAppAudio(item.itemId, {
          ...audio,
          transcript: {
            status: "unavailable",
            reason: known ? error.message : "The transcript could not be read.",
          },
        });
    }
  }

  /** Looks up the attachment for audio saved before attachments were recorded. */
  async #findAudio(item: PhoneInboxItem): Promise<WhatsAppAudio | undefined> {
    const { chatId, messageId, account } = item.whatsappMessage!;
    const { data } = await this.#request("read_messages", {
      ...(account && { account }),
      chat_id: chatId,
      around_message_id: messageId,
      context: 0,
    });
    const page = messagePage.parse(typeof data === "string" ? JSON.parse(data) : data);
    const message = (page.messages ?? [])
      .map((value) => whatsappMessageSchema.safeParse(value).data)
      .find((value) => value?.id === messageId);
    const audio = message && messageAudio(message);
    if (!audio) {
      this.#attempts.set(item.itemId, { failures: 0, at: Infinity });
      return undefined;
    }
    const summary = item.summary.replace(
      /audio$/,
      messageLabel(message, ownerLanguage(this.#ledger)),
    );
    this.#ledger.phoneErrands.setWhatsAppAudio(item.itemId, audio, summary);
    return audio;
  }

  async transcript(ref: FileRef): Promise<string> {
    const deadline = Date.now() + TRANSCRIPT_TIMEOUT_MS;
    let outcome = await this.#request("get_attachment", { ...argsOf(ref), format: "transcript" });
    for (;;) {
      const job = pendingJob.safeParse(outcome.data);
      if (!job.success) break;
      if (Date.now() > deadline) throw new AttachmentError(true, "Transcription timed out.");
      await Bun.sleep((job.data.retry_after_seconds ?? 2) * 1000);
      outcome = await this.#request("get_attachment", {
        job_id: job.data.job_id,
        ...(ref.account && { account: ref.account }),
      });
    }
    const text = withoutLabel(outcome).replaceAll("\0", "").trim();
    if (!text) throw new AttachmentError(false, "No intelligible speech was recognized.");
    return text;
  }
}
