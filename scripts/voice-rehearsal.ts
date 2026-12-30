/**
 * A local stand-in for GPT-Live, so that a whole call can be rehearsed without paying for a voice.
 *
 * It answers the same session request with a real WebRTC peer, streams transcripts at the pace of
 * speech, takes the same appends and hands work over the same way. A small text model finds the
 * words, briefed with the session's own instructions. The daemon, its judges, the Brain, the tools
 * and the deliveries are the real ones. `voice-rehearsal-preload.ts` points a test daemon here.
 *
 * What it cannot show is anything about a voice: how she sounds, when she cuts in, what she
 * mishears, or what GPT-Live itself would have said. Speech is a hum of the right length.
 */
import type { ServerWebSocket } from "bun";
import { chromium, type Page } from "playwright-core";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { readMeteredResponse } from "../packages/provider-openai/src/request-usage.ts";
import { mostUsd } from "./lab-spend-gate.ts";
import type { Purse } from "./voice-spend.ts";

export const REHEARSAL_MODEL = "gpt-6-luna";
export const WORDS_PER_SECOND = 3;
/** How a phone menu speaks, and how long after a word its transcript came, both as on a live call. */
const MENU_WORDS_PER_SECOND = 2.3;
const MENU_PAUSE_MS = 350;
const MENU_LAG_MS = 1_400;

/** How long a phone menu takes to say this. It pauses between two sentences. */
export function menuSpeechMs(text: string): number {
  const words = text.trim().split(/\s+/u);
  const pauses = words.slice(0, -1).filter((word) => word.endsWith(".")).length;
  return (words.length * 1_000) / MENU_WORDS_PER_SECOND + pauses * MENU_PAUSE_MS;
}
/** The breath before an answer. */
const ANSWER_AFTER_MS = 600;
/** Two models can say goodbye forever. */
const MAX_TURNS = 150;

export type Role = "assistant" | "caller";
type Message = { role: "developer" | "user" | "assistant"; content: string };
export type Reply = { say: string; hand_over: boolean };
export type Reader = (instructions: string, history: readonly Message[]) => Promise<Reply>;
type Event = { type: string } & Record<string, unknown>;

/** What a session is created with, as far as a conversation in text needs it. */
type SessionRequest = {
  session?: {
    model?: string;
    instructions?: string;
    input?: { role?: string; content?: { text?: string }[] }[];
    /** The quiet after which it goes to standby. Without it a session never does. */
    idle_timeout_s?: number;
  };
  transport?: { sdp?: string; dcid?: number };
};

const HANDING_OVER =
  'Reply with what you say aloud next, in "say". Leave it empty to stay silent. "hand_over" is how you delegate: set it to true whenever your instructions have you delegate something now, with or without words, be it a lookup, an action or hanging up. Never invent a result: it arrives later as an update.';
const TALKING =
  'Reply with what you say aloud next, in "say": a sentence or two, as on the phone. Leave it empty to stay silent. "hand_over" is always false.';

const replyFormat = {
  type: "json_schema",
  name: "turn",
  strict: true,
  schema: {
    type: "object",
    properties: { say: { type: "string" }, hand_over: { type: "boolean" } },
    required: ["say", "hand_over"],
    additionalProperties: false,
  },
};

/** One structured answer from a text model, or nothing. Its cost is added to `spent`. */
export async function askModel(
  apiKey: string,
  model: string,
  request: {
    instructions: string;
    input: unknown;
    format: object;
    maxOutputTokens?: number;
    timeoutMs?: number;
  },
  spent: Purse,
): Promise<string | undefined> {
  const maxOutput = request.maxOutputTokens ?? 1_500;
  const body = JSON.stringify({
    model,
    store: false,
    reasoning: { effort: "low" },
    max_output_tokens: maxOutput,
    instructions: request.instructions,
    input: request.input,
    text: { format: request.format },
  });
  // The most this call can cost goes to the books before it is asked.
  const bytes = Buffer.byteLength(body);
  const most = mostUsd({ provider: "openai", model, bytes, maxOutput, searches: 0 });
  const release = await spent.hold?.(most ?? Infinity);
  // Until it is answered or refused, it may be billed in full.
  let unanswered = true;
  try {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(request.timeoutMs ?? 30_000),
    });
    if (!response.ok) {
      unanswered = false;
      throw new Error(`The rehearsal model: HTTP ${response.status} ${await response.text()}`);
    }
    const { output } = (await readMeteredResponse(
      response,
      model,
      new Date().toISOString(),
      (usage) => {
        spent.usd += priceLlmUsage(usage).costUsd;
      },
    )) as { output: { content?: { type: string; text?: string }[] }[] };
    unanswered = false;
    return (
      output
        .flatMap(({ content }) => content ?? [])
        // It can think aloud in a message before the answer.
        .findLast(({ type }) => type === "output_text")?.text
    );
  } finally {
    // What is held stays in the books by itself. Without a limit nothing else would count it.
    if (unanswered && !release) spent.usd += most ?? 0;
    release?.(unanswered);
  }
}

/** The words come from a text model. Its cost is added up as the calls are made. */
export function createReader(apiKey: string, model = REHEARSAL_MODEL, hold?: Purse["hold"]) {
  const spent: Purse = { usd: 0, hold };
  const underWay = new Set<Promise<unknown>>();
  const ask = (instructions: string, history: readonly Message[]) => {
    const asked = askModel(
      apiKey,
      model,
      {
        instructions,
        input: history.length ? history : [{ role: "developer", content: "The call is up." }],
        format: replyFormat,
      },
      spent,
    );
    underWay.add(asked);
    const over = () => void underWay.delete(asked);
    void asked.then(over, over);
    return asked;
  };
  const read: Reader = async (...turn) => {
    // Now and then a reply has no message in it. That is no reason to lose the call.
    const text = (await ask(...turn)) || (await ask(...turn));
    if (!text) throw new Error("The rehearsal model returned no words");
    return JSON.parse(text) as Reply;
  };
  /** Resolves once every call under way has said what it cost. */
  const idle = async () => {
    while (underWay.size) await Promise.allSettled(underWay);
  };
  return { read, spent, idle };
}

/** Its timings and turns come from the line, so nothing about them counts as measured. */
export const wasRehearsed = ({ voices }: Record<string, unknown>) =>
  (voices as { line?: string } | undefined)?.line === "rehearsal";

/** To reserve before a call: several times what a rehearsed minute has cost. */
export const rehearsalUsd = (seconds: number) => (seconds / 60) * 0.01;

/** In a headless browser: one peer for each session, which hums while the session speaks. */
const PEERS = `(() => {
  const context = new AudioContext();
  const peers = new Map();
  window.answer = async (id, sdp, dcid) => {
    await context.resume();
    const out = context.createMediaStreamDestination();
    const voice = context.createGain();
    voice.gain.value = 0;
    const hum = context.createOscillator();
    hum.frequency.value = 180;
    hum.connect(voice).connect(out);
    hum.start();
    const peer = new RTCPeerConnection();
    const entry = { peer, voice, hum, channel: undefined };
    peers.set(id, entry);
    peer.addTrack(out.stream.getAudioTracks()[0], out.stream);
    const carry = (channel) => {
      entry.channel = channel;
      channel.addEventListener("message", ({ data }) => window.received(id, String(data)));
      if (channel.readyState === "open") void window.opened(id);
      else channel.addEventListener("open", () => window.opened(id));
    };
    // A channel both ends agreed on beforehand is never announced.
    if (dcid === null) peer.addEventListener("datachannel", ({ channel }) => carry(channel));
    else carry(peer.createDataChannel("oai-events", { negotiated: true, id: dcid }));
    await peer.setRemoteDescription({ type: "offer", sdp });
    await peer.setLocalDescription(await peer.createAnswer());
    // The other end is given no candidates later, so the answer has to hold them all.
    if (peer.iceGatheringState !== "complete")
      await new Promise((done) => peer.addEventListener("icegatheringstatechange", () => {
        if (peer.iceGatheringState === "complete") done();
      }));
    return peer.localDescription.sdp;
  };
  window.emit = (id, raw) => {
    const channel = peers.get(id)?.channel;
    if (channel?.readyState === "open") channel.send(raw);
  };
  window.hum = (id, on) => {
    const voice = peers.get(id)?.voice;
    if (voice) voice.gain.value = on ? 0.2 : 0;
  };
  window.hangUp = (id) => {
    peers.get(id)?.hum.stop();
    peers.get(id)?.peer.close();
    peers.delete(id);
  };
})()`;

/** So long after her last word somebody takes it that she has said what she had to say. */
const ANSWERED_MS = 4_000;
/** After that somebody goes on although she has not answered. */
const ANSWER_TAKES_AT_MOST_MS = 90_000;

/** Sounds are performed on a real call, so the other side never reads their names. */
const heardWords = (text: string) => text.replace(/\[[^\]]*\]\s*/gu, "");

/**
 * One speaker at a time, and an answer to whatever was said last.
 *
 * Its standby is that of GPT-Live, as measured in docs/spikes/live-standby-2026-12-14.md: an open
 * handoff keeps the line awake, only speech wakes it, and a commentary that comes to a sleeping line
 * waits there until the next words of the other side.
 */
class Session {
  readonly id = `live_rehearsal_${crypto.randomUUID().replaceAll("-", "")}`;
  readonly startedAt = Date.now();
  readonly sockets = new Set<ServerWebSocket<Session>>();
  readonly history: Message[] = [];
  /** What has come in since the other side began to speak. It stands after their words. */
  private meanwhile: Message[] | undefined;
  closed = false;
  private open = false;
  /** Events from before the page could receive any. */
  private readonly held: string[] = [];
  private thinking = false;
  private due = false;
  private turns = 0;
  /** The handoffs that nothing has concluded yet. */
  private readonly handoffs = new Set<string>();
  private paused = false;
  private activeAt = Date.now();
  private spokeAt = 0;
  private readonly standby: Timer | undefined;

  constructor(
    readonly line: RehearsalLine,
    readonly role: Role,
    private readonly request: SessionRequest,
  ) {
    for (const { role: from, content } of request.session?.input ?? []) {
      const text = content?.map((part) => part.text ?? "").join("") ?? "";
      if (text)
        this.history.push({
          role: from === "user" || from === "assistant" ? from : "developer",
          content: text,
        });
    }
    const idleSeconds = request.session?.idle_timeout_s;
    if (idleSeconds)
      this.standby = setInterval(() => {
        if (this.paused || this.thinking || this.handoffs.size) return;
        if (Date.now() - this.activeAt > idleSeconds * 1_000) {
          this.paused = true;
          this.emit({ type: "session.paused" });
        }
      }, 1_000);
  }

  get instructions() {
    return `${this.request.session?.instructions ?? ""}\n\n${this.role === "assistant" ? HANDING_OVER : TALKING}`;
  }

  private get started(): Event {
    const { input: _input, ...session } = this.request.session ?? {};
    return { type: "session.started", session: { ...session, id: this.id, status: "active" } };
  }

  emit(event: Event) {
    if (this.closed && event.type !== "session.closed") return;
    const raw = JSON.stringify({ event_id: `event_${crypto.randomUUID()}`, ...event });
    for (const socket of this.sockets) socket.send(raw);
    if (this.open) this.toPage(raw);
    else this.held.push(raw);
  }

  private toPage(raw: string) {
    void this.line.page
      .evaluate(`window.emit(${JSON.stringify(this.id)}, ${JSON.stringify(raw)})`)
      .catch(this.line.failed);
  }

  attach(socket: ServerWebSocket<Session>) {
    this.sockets.add(socket);
    socket.send(JSON.stringify({ event_id: `event_${crypto.randomUUID()}`, ...this.started }));
  }

  /** The call is up. Whoever was given an opening line says it. */
  opened() {
    if (this.open) return;
    this.open = true;
    this.emit(this.started);
    for (const raw of this.held.splice(0)) this.toPage(raw);
    void this.answer();
  }

  private wake() {
    this.activeAt = Date.now();
    if (!this.paused) return;
    this.paused = false;
    this.emit({ type: "session.resumed" });
  }

  receive(raw: string) {
    const event = JSON.parse(raw) as Event & {
      content?: string;
      event_id?: string;
      delegation_id?: string | null;
    };
    if (event.type === "session.close") return this.close();
    const kind = /^session\.(thinking|instructions|commentary)\.append$/u.exec(event.type)?.[1];
    if (!kind || typeof event.content !== "string") return;
    const content =
      kind === "commentary"
        ? `Say this now in your own words, and keep every fact in it: ${event.content}`
        : kind === "thinking"
          ? `For you to know. Nobody said it on the call: ${event.content}`
          : event.content;
    this.note(content);
    const at = Date.now() - this.startedAt;
    this.emit({
      type: `session.${kind}.appended`,
      client_event_id: event.event_id,
      start_ms: at,
      end_ms: at + 200,
    });
    if (kind === "commentary") {
      // Only what is said for a handoff concludes it. A note about it does not.
      if (event.delegation_id) this.handoffs.delete(event.delegation_id);
      this.activeAt = Date.now();
      void this.answer();
    }
  }

  /** Tells this side of something that has happened, for it to react to in its own way. */
  prompt(content: string) {
    this.note(content);
    void this.answer();
  }

  private note(content: string) {
    (this.meanwhile ?? this.history).push({ role: "developer", content });
  }

  /** Words of the other side, as they are spoken. Their transcript can take a while. */
  hear(delta: string, startMs: number, endMs: number, lagMs = 0) {
    this.wake();
    this.meanwhile ??= [];
    const event = {
      type: "session.input_transcript.delta",
      delta,
      start_ms: startMs,
      end_ms: endMs,
    };
    if (lagMs) setTimeout(() => this.emit(event), lagMs);
    else this.emit(event);
  }

  heard(text: string) {
    this.history.push({ role: "user", content: text }, ...(this.meanwhile ?? []));
    this.meanwhile = undefined;
    void this.answer();
  }

  /** It has said something since, and is at nothing any more. */
  hasAnswered(since: number) {
    const isBusy = this.thinking || this.due || this.handoffs.size > 0;
    return !isBusy && this.spokeAt > since && Date.now() - this.activeAt > ANSWERED_MS;
  }

  private async answer() {
    if (this.role === "caller" && this.line.callerReads) return;
    this.due = true;
    if (this.thinking || !this.open || this.paused) return;
    this.thinking = true;
    try {
      while (this.due && !this.closed && this.turns < MAX_TURNS) {
        await Bun.sleep(ANSWER_AFTER_MS);
        await this.line.quiet();
        this.due = false;
        // It has just said a line it was given, and nobody has answered yet.
        if (this.history.at(-1)?.role === "assistant") continue;
        this.turns++;
        const before = this.history.length;
        const reply = await this.line.read(this.instructions, [...this.history]);
        // Whatever the other side said while this one was thinking makes the answer stale.
        await this.line.quiet();
        if (this.closed) return;
        // So does a line this one was given to say meanwhile.
        if (this.due || this.history.slice(before).some(({ role }) => role === "assistant"))
          continue;
        if (reply.hand_over && this.role === "assistant") {
          const id = `item_${crypto.randomUUID().replaceAll("-", "")}`;
          this.handoffs.add(id);
          this.emit({
            type: "session.delegation.created",
            offset_ms: Date.now() - this.startedAt,
            delegation: { id, type: "delegation", target: "client" },
          });
          this.history.push({
            role: "developer",
            content: "You delegated this just now. Delegate again only for something else.",
          });
        }
        if (!reply.say.trim()) continue;
        await this.line.say(this, reply.say.trim());
        this.spokeAt = Date.now();
      }
    } catch (error) {
      if (!this.closed) this.line.failed(error);
    } finally {
      this.thinking = false;
      this.activeAt = Date.now();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.standby);
    this.emit({ type: "session.closed" });
    for (const socket of this.sockets) socket.close();
    void this.line.page
      .evaluate(`window.hangUp(${JSON.stringify(this.id)})`)
      .catch(() => undefined);
  }
}

export class RehearsalLine {
  private readonly sessions = new Map<string, Session>();
  private floor: Promise<void> = Promise.resolve();
  private readonly server: Bun.Server<Session>;
  /** While the caller's end is silent, nothing said there reaches her. */
  callerMuted = false;
  /** The caller has only the lines of `readOut`, and thinks of none. */
  callerReads = false;
  private silenced = false;
  /** Rejects when a side can no longer answer. The rest of the call would only be silence. */
  readonly failure: Promise<never>;
  readonly failed: (error: unknown) => void;

  private constructor(
    readonly page: Pick<Page, "evaluate">,
    readonly read: Reader,
    private readonly stop: () => Promise<void>,
  ) {
    const { promise, reject } = Promise.withResolvers<never>();
    promise.catch(() => undefined);
    this.failure = promise;
    this.failed = reject;
    this.server = Bun.serve<Session>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, server) => this.serve(request, server),
      websocket: {
        open: (socket) => socket.data.attach(socket),
        message: (socket, raw) => socket.data.receive(String(raw)),
        close: (socket) => void socket.data.sockets.delete(socket),
      },
    });
  }

  static async open(read: Reader) {
    const browser = await chromium.launch({
      // The harness stops its own children on Ctrl-C. Playwright would end the process first.
      handleSIGINT: false,
      executablePath: Bun.which("chromium") ?? Bun.which("google-chrome-stable") ?? undefined,
      args: [
        "--autoplay-policy=no-user-gesture-required",
        "--mute-audio",
        // The other peer runs in another process, which cannot look up a hidden local address.
        "--disable-features=WebRtcHideLocalIpsWithMdns",
      ],
    });
    try {
      return await RehearsalLine.on(await browser.newPage(), read, () => browser.close());
    } catch (error) {
      await browser.close();
      throw error;
    }
  }

  /** The line on a page that is already open. */
  static async on(
    page: Pick<Page, "evaluate" | "exposeFunction" | "goto">,
    read: Reader,
    stop: () => Promise<void>,
  ) {
    const line = new RehearsalLine(page, read, stop);
    await page.exposeFunction("received", (id: string, raw: string) =>
      line.sessions.get(id)?.receive(raw),
    );
    await page.exposeFunction("opened", (id: string) => line.sessions.get(id)?.opened());
    await page.goto(`http://127.0.0.1:${line.server.port}/`);
    await page.evaluate(PEERS);
    return line;
  }

  /** Where that side of the call finds its `/v1/live` endpoints. */
  url(role: Role) {
    return `http://127.0.0.1:${this.server.port}/${role}`;
  }

  private async serve(request: Request, server: Bun.Server<Session>) {
    const { pathname } = new URL(request.url);
    // A web page must not be able to start or read a call.
    if (request.headers.has("origin")) return new Response(null, { status: 403 });
    if (pathname === "/")
      return new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
    const attached = /^\/\w+\/v1\/live\/sessions\/([^/]+)\/attach$/u.exec(pathname)?.[1];
    if (attached) {
      const session = this.sessions.get(attached);
      if (!session || session.closed) return new Response(null, { status: 404 });
      return server.upgrade(request, { data: session })
        ? undefined
        : new Response(null, { status: 426 });
    }
    const role = /^\/(assistant|caller)\/v1\/live\/sessions$/u.exec(pathname)?.[1] as Role;
    if (!role || request.method !== "POST" || this.silenced)
      return new Response(null, { status: 404 });
    const body = (await request.json()) as SessionRequest;
    const session = new Session(this, role, body);
    this.sessions.set(session.id, session);
    const sdp = await this.page.evaluate<string>(
      `window.answer(${JSON.stringify(session.id)}, ${JSON.stringify(body.transport?.sdp ?? "")}, ${JSON.stringify(body.transport?.dcid ?? null)})`,
    );
    return Response.json({ session: { id: session.id }, transport: { type: "webrtc", sdp } });
  }

  private current(role: Role) {
    return [...this.sessions.values()].findLast((s) => s.role === role && !s.closed);
  }

  /** Resolves once nobody is speaking. */
  async quiet() {
    let floor: Promise<void>;
    do {
      floor = this.floor;
      await floor;
    } while (floor !== this.floor);
  }

  say(speaker: Session, text: string) {
    const turn = this.floor.then(() => this.speak(speaker, text));
    this.floor = turn.catch(() => undefined);
    return turn;
  }

  /** The caller says exactly this at the next pause, so that rehearsals can be compared. */
  async recite(text: string) {
    const caller = this.current("caller");
    if (!caller) throw new Error("There is no caller on the line");
    await this.quiet();
    await this.say(caller, text);
  }

  /**
   * The caller says exactly these lines, each once she has answered the one before. A text model that
   * plays somebody who pushes or pries says something kinder. Ends with the call or the last answer.
   */
  async readOut(lines: readonly string[]) {
    let since = 0;
    const answered = async () => {
      const latest = Date.now() + ANSWER_TAKES_AT_MOST_MS;
      while (Date.now() < latest && this.current("caller")) {
        await this.quiet();
        if (this.current("assistant")?.hasAnswered(since)) return;
        await Bun.sleep(200);
      }
    };
    await answered();
    for (const line of lines) {
      if (!this.current("caller")) return;
      since = Date.now();
      await this.recite(line);
      await answered();
    }
  }

  /** Something the caller could not hear happens on their side, such as a key that was pressed. */
  prompt(content: string) {
    this.current("caller")?.prompt(content);
  }

  /** A scripted caller, whose words the driver already knows. */
  async callerSays(text: string) {
    const listener = this.current("assistant");
    if (!listener) throw new Error("Nobody is on the rehearsal line");
    const turn = this.floor.then(() => this.words(text, undefined, listener));
    this.floor = turn.catch(() => undefined);
    await turn;
    listener.heard(text);
  }

  /**
   * A machine at the other end, which talks over her and stops at a key. She takes it for one turn,
   * as GPT-Live does, and its words are transcribed as late as there. Returns what it got to say.
   */
  async machineSays(text: string, isStopped: () => boolean): Promise<string> {
    const listener = this.current("assistant");
    if (!listener) throw new Error("Nobody is on the rehearsal line");
    const from = Date.now();
    let said = "";
    for (const word of text.match(/\S+\s*/gu) ?? []) {
      if (isStopped() || listener.closed) break;
      const at = Date.now() - listener.startedAt;
      said += word;
      listener.hear(word, at, at + 200, MENU_LAG_MS);
      await Bun.sleep(Math.max(0, from + menuSpeechMs(said) - Date.now()));
    }
    if (said) listener.heard(said.trim());
    return said.trim();
  }

  private async speak(speaker: Session, text: string) {
    if (speaker.closed || (speaker.role === "caller" && this.callerMuted)) return;
    const listener = this.current(speaker.role === "assistant" ? "caller" : "assistant");
    const hum = (on: boolean) =>
      this.page.evaluate(`window.hum(${JSON.stringify(speaker.id)}, ${on})`);
    speaker.history.push({ role: "assistant", content: text });
    await hum(true);
    try {
      await this.words(text, speaker, listener);
    } finally {
      await hum(false).catch(() => undefined);
    }
    listener?.heard(heardWords(text));
  }

  private async words(text: string, speaker: Session | undefined, listener: Session | undefined) {
    for (const word of text.match(/\S+\s*/gu) ?? []) {
      const at = Date.now();
      const span = (session: Session) =>
        [at - session.startedAt, at - session.startedAt + 200] as const;
      if (speaker?.closed) return;
      if (speaker) {
        const [start_ms, end_ms] = span(speaker);
        speaker.emit({
          type: "session.output_transcript.delta",
          delta: word,
          start_ms,
          end_ms,
        });
      }
      const heard = heardWords(word);
      if (listener && heard) listener.hear(heard, ...span(listener));
      await Bun.sleep(1_000 / WORDS_PER_SECOND);
    }
  }

  /** Ends every session and takes no new one, so that no more words are asked of a model. */
  silence() {
    this.silenced = true;
    for (const session of this.sessions.values()) session.close();
  }

  async close() {
    this.silence();
    await this.server.stop(true);
    await this.stop();
  }
}
