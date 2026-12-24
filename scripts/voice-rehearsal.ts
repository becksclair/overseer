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
 *
 * Given a voice (`voice-caller.ts`), the same line plays the caller of a live call, so that only the
 * assistant needs a GPT-Live session. `listenIn` tells this caller what is said on that call.
 */
import type { ServerWebSocket } from "bun";
import { chromium, type Page } from "playwright-core";
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { readMeteredResponse } from "../packages/provider-openai/src/request-usage.ts";
import type { CallerVoice, Sentence } from "./voice-caller.ts";
import type { Said } from "./voice-takes.ts";

export const REHEARSAL_MODEL = "gpt-6-luna";
const WORDS_PER_SECOND = 3;
/** The breath before an answer. */
const ANSWER_AFTER_MS = 600;
/** GPT-Live goes on standby after this long, as the daemon asks it to. */
const STANDBY_AFTER_MS = 12_000;
/** Her last words can arrive this long after her voice. */
const TRAILING_WORDS_MS = 300;
/** In the middle of a sentence she is only drawing breath. */
const UNFINISHED_MS = 1_200;
/** Nobody leaves a silence this long on a live call without going on. */
const GO_ON_AFTER_MS = 5_000;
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

/** The words come from a text model. Its cost is added up as the calls are made. */
export function createReader(
  apiKey: string,
  { model = REHEARSAL_MODEL, effort = "low" }: { model?: string; effort?: "none" | "low" } = {},
) {
  const spent = { usd: 0 };
  const ask = async (instructions: string, history: readonly Message[]) => {
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        store: false,
        reasoning: { effort },
        max_output_tokens: 1_500,
        instructions,
        input: history.length ? history : [{ role: "developer", content: "The call is up." }],
        text: { format: replyFormat },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error(`The rehearsal model: HTTP ${response.status} ${await response.text()}`);
    const { output } = (await readMeteredResponse(
      response,
      model,
      new Date().toISOString(),
      (usage) => {
        spent.usd += priceLlmUsage(usage).costUsd;
      },
    )) as { output: { content?: { type: string; text?: string }[] }[] };
    return (
      output
        .flatMap(({ content }) => content ?? [])
        // It can think aloud in a message before the answer.
        .findLast(({ type }) => type === "output_text")?.text
    );
  };
  const read: Reader = async (...turn) => {
    // Now and then a reply has no message in it. That is no reason to lose a paid call.
    const text = (await ask(...turn)) || (await ask(...turn));
    if (!text) throw new Error("The rehearsal model returned no words");
    return JSON.parse(text) as Reply;
  };
  return { read, spent };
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
    const entry = { peer, voice, hum, out, channel: undefined };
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
  window.play = async (id, wav) => {
    const out = peers.get(id)?.out;
    if (!out) return;
    const source = context.createBufferSource();
    source.buffer = await context.decodeAudioData(Uint8Array.from(atob(wav), (c) => c.charCodeAt(0)).buffer);
    source.connect(out);
    await new Promise((ended) => {
      source.addEventListener("ended", ended, { once: true });
      source.start();
    });
  };
  window.hangUp = (id) => {
    peers.get(id)?.hum.stop();
    peers.get(id)?.peer.close();
    peers.delete(id);
  };
})()`;

/** Sounds are performed on a real call, so the other side never reads their names. */
const heardWords = (text: string) => text.replace(/\[[^\]]*\]\s*/gu, "");

/**
 * In the call's page: tells a caller on this line what the assistant says and when she is audible.
 * Her words can trail her voice, so the two are reported apart.
 */
const LISTEN_IN = `(() => {
  const mic = window.overseerSyntheticMic;
  const channel = window.__partnerEvents;
  let from = mic.trace.length;
  let audible = false;
  const timer = setInterval(() => {
    if (channel.readyState === "closed") return clearInterval(timer);
    if (channel.readyState !== "open") return;
    const words = mic.trace
      .slice(from)
      .filter(({ type }) => type === "session.output_transcript.delta")
      .map(({ transcript }) => transcript ?? "")
      .join("");
    from = mic.trace.length;
    const now = Date.now() - mic.heardAt < 350;
    if (words || now !== audible) channel.send(JSON.stringify({ type: "line.other", words, audible: now }));
    audible = now;
  }, 100);
})()`;

export const listenIn = (page: { evaluate<T>(expression: string): Promise<T> }) =>
  page.evaluate<void>(LISTEN_IN);

/** One speaker at a time, and an answer to whatever was said last. */
class Session {
  readonly id = `live_rehearsal_${crypto.randomUUID().replaceAll("-", "")}`;
  readonly startedAt = Date.now();
  readonly sockets = new Set<ServerWebSocket<Session>>();
  readonly history: Message[] = [];
  closed = false;
  private open = false;
  private thinking = false;
  private due = false;
  private turns = 0;
  private paused = false;
  private activeAt = Date.now();
  private standby: Timer;
  /** Words of an assistant who is on GPT-Live, until she pauses. */
  private unanswered = "";
  private pausing: Timer | undefined;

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
    this.standby = setInterval(() => {
      if (line.voice) return line.patient ? undefined : this.goOn();
      if (!this.paused && !this.thinking && Date.now() - this.activeAt > STANDBY_AFTER_MS) {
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
    void this.answer();
  }

  /** On a live call a silence is paid for, and a caller who waits for nothing makes one. */
  private goOn() {
    if (!this.open || this.thinking || this.line.callerMuted || this.line.busy) this.touch();
    else if (Date.now() - this.activeAt > GO_ON_AFTER_MS) {
      this.touch();
      this.history.push({
        role: "developer",
        content: "It has gone quiet. Go on, unless you have said goodbye or were asked to wait.",
      });
      void this.answer();
    }
  }

  private touch() {
    this.activeAt = Date.now();
  }

  private wake() {
    this.touch();
    if (!this.paused) return;
    this.paused = false;
    this.emit({ type: "session.resumed" });
  }

  receive(raw: string) {
    const event = JSON.parse(raw) as Event & { content?: string; event_id?: string };
    if (event.type === "session.close") return this.close();
    if (event.type === "line.other") return this.overhear(event);
    const kind = /^session\.(thinking|instructions|commentary)\.append$/u.exec(event.type)?.[1];
    if (!kind || typeof event.content !== "string") return;
    const content =
      kind === "commentary"
        ? `Say this now in your own words, and keep every fact in it: ${event.content}`
        : kind === "thinking"
          ? `For you to know. Nobody said it on the call: ${event.content}`
          : event.content;
    this.history.push({ role: "developer", content });
    const at = Date.now() - this.startedAt;
    this.emit({
      type: `session.${kind}.appended`,
      client_event_id: event.event_id,
      start_ms: at,
      end_ms: at + 200,
    });
    if (kind === "commentary") {
      this.wake();
      void this.answer();
    }
  }

  /** Tells this side of something that has happened, for it to react to in its own way. */
  prompt(content: string) {
    this.history.push({ role: "developer", content });
    this.wake();
    void this.answer();
  }

  private overhear({ words, audible }: Event) {
    // Until her pause has turned out to be the end of her turn, she still has the floor.
    this.line.otherAudible = true;
    if (typeof words === "string" && words) {
      const at = Date.now() - this.startedAt;
      this.unanswered += heardWords(words);
      if (heardWords(words)) this.hear(heardWords(words), at, at + 100);
    }
    clearTimeout(this.pausing);
    const finished = !this.unanswered.trim() || /[.!?…]["”'»)\]]*$/u.test(this.unanswered.trim());
    if (!audible)
      this.pausing = setTimeout(
        () => this.afterPause(),
        finished ? TRAILING_WORDS_MS : UNFINISHED_MS,
      );
  }

  private afterPause() {
    this.line.otherAudible = false;
    const said = this.unanswered.trim();
    if (!said || this.closed) return;
    this.unanswered = "";
    this.line.said.push({ at: Date.now(), role: "assistant", text: said });
    this.history.push({ role: "user", content: said });
    // A murmur under the caller's own words asks for nothing.
    if (!this.line.speaking) void this.answer();
  }

  /** Words of the other side, as they are spoken. */
  hear(delta: string, startMs: number, endMs: number) {
    this.wake();
    this.emit({ type: "session.input_transcript.delta", delta, start_ms: startMs, end_ms: endMs });
  }

  heard(text: string) {
    this.history.push({ role: "user", content: text });
    void this.answer();
  }

  private async answer() {
    this.due = true;
    if (this.thinking || !this.open) return;
    this.thinking = true;
    try {
      while (this.due && !this.closed && this.turns < MAX_TURNS) {
        // A live assistant has already been silent for a moment by now.
        if (!this.line.voice) await Bun.sleep(ANSWER_AFTER_MS);
        await this.line.quiet();
        this.due = false;
        this.turns++;
        const before = this.history.length;
        const reply = await this.line.read(this.instructions, [...this.history]);
        const speech = this.due ? undefined : this.line.voice?.sentences(heardWords(reply.say));
        await speech?.[0]?.clip();
        // Whatever the other side said while this one was thinking makes the answer stale.
        await this.line.quiet();
        if (this.closed) return;
        // So does a line this one was given to say meanwhile.
        if (this.due || this.history.slice(before).some(({ role }) => role === "assistant"))
          continue;
        if (reply.hand_over && this.role === "assistant") {
          const id = `item_${crypto.randomUUID().replaceAll("-", "")}`;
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
        if (reply.say.trim()) await this.line.say(this, reply.say.trim(), speech);
      }
    } catch (error) {
      if (!this.closed) this.line.failed(error);
    } finally {
      this.thinking = false;
      this.touch();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.standby);
    clearTimeout(this.pausing);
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
  /** The caller lets a silence stand, however long. Only the harness or the other side ends it. */
  patient = false;
  /** An assistant who is on GPT-Live has the floor. */
  otherAudible = false;
  speaking = false;
  /** Both sides of the call, turn by turn. */
  readonly said: Said[] = [];
  /** Rejects when a side can no longer answer. The rest of the call would only be silence. */
  readonly failure: Promise<never>;
  readonly failed: (error: unknown) => void;

  private constructor(
    readonly page: Pick<Page, "evaluate">,
    readonly read: Reader,
    private readonly stop: () => Promise<void>,
    /** Has the caller speak on a live call. Without it both sides are here and hum. */
    readonly voice?: CallerVoice,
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

  static async open(read: Reader, voice?: CallerVoice) {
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
      return await RehearsalLine.on(await browser.newPage(), read, () => browser.close(), voice);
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
    voice?: CallerVoice,
  ) {
    const line = new RehearsalLine(page, read, stop, voice);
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
    if (!role || request.method !== "POST") return new Response(null, { status: 404 });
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

  get busy() {
    return this.speaking || this.otherAudible;
  }

  /** Resolves once nobody is speaking. */
  async quiet() {
    let floor: Promise<void>;
    do {
      floor = this.floor;
      await floor;
      while (this.otherAudible) await Bun.sleep(50);
    } while (floor !== this.floor);
  }

  say(speaker: Session, text: string, speech?: Sentence[]) {
    const turn = this.floor.then(() => this.speak(speaker, text, speech));
    this.floor = turn.catch(() => undefined);
    return turn;
  }

  /** The caller says exactly this at the next pause, so that calls can be compared. */
  async recite(text: string) {
    const caller = this.current("caller");
    if (!caller) throw new Error("There is no caller on the line");
    const speech = this.voice?.sentences(text);
    await speech?.[0]?.clip();
    await this.quiet();
    await this.say(caller, text, speech);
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

  private async speak(speaker: Session, text: string, speech?: Sentence[]) {
    if (speaker.closed || (speaker.role === "caller" && this.callerMuted)) return;
    const listener = this.current(speaker.role === "assistant" ? "caller" : "assistant");
    const hum = (on: boolean) =>
      this.page.evaluate(`window.hum(${JSON.stringify(speaker.id)}, ${on})`);
    speaker.history.push({ role: "assistant", content: text });
    this.said.push({
      at: Date.now(),
      role: speaker.role === "caller" ? "user" : "assistant",
      text: heardWords(text),
    });
    this.speaking = true;
    try {
      if (speech) await this.play(speaker, speech, listener);
      else {
        await hum(true);
        await this.words(text, speaker, listener);
      }
    } finally {
      this.speaking = false;
      await hum(false).catch(() => undefined);
    }
    listener?.heard(heardWords(text));
  }

  /** The first sentence is spoken while the next ones are still being made. */
  private async play(speaker: Session, speech: Sentence[], listener: Session | undefined) {
    const clips = speech.map(({ text, clip }) => ({ text, clip: clip() }));
    // One that fails while an earlier one plays is reported when its turn comes.
    for (const { clip } of clips) clip.catch(() => undefined);
    for (const { text, clip } of clips) {
      const { wav, ms } = await clip;
      if (speaker.closed) return;
      const audio = JSON.stringify(Buffer.from(wav).toString("base64"));
      await Promise.all([
        this.words(`${text} `, speaker, listener, ms),
        this.page.evaluate(`window.play(${JSON.stringify(speaker.id)}, ${audio})`),
      ]);
    }
  }

  private async words(
    text: string,
    speaker: Session | undefined,
    listener: Session | undefined,
    ms?: number,
  ) {
    const all = text.match(/\S+\s*/gu) ?? [];
    const each = ms === undefined ? 1_000 / WORDS_PER_SECOND : ms / all.length;
    for (const word of all) {
      const at = Date.now();
      const span = (session: Session) =>
        [at - session.startedAt, at - session.startedAt + Math.min(each, 200)] as const;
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
      await Bun.sleep(each);
    }
  }

  async close() {
    for (const session of this.sessions.values()) session.close();
    await this.server.stop(true);
    await this.stop();
  }
}
