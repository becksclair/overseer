import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { OpenAiLiveGateway, type FunctionCall } from "../packages/provider-openai/src/index.ts";
import type { OperatorDriver } from "../apps/control/src/operator-drivers.ts";
import type { Meter } from "./comparison-meter.ts";
import type { Session } from "./comparison.ts";
import { measureVoiceTurn } from "./trial-voice-timing.ts";

const prompt =
  "Kate, please delegate a fresh check of the active watch rules for this test session to your operator now. When the result comes back, say only the number, once, then stop.";

export function syntheticClip(dir: string) {
  const path = join(dir, "input.wav");
  const result = Bun.spawnSync(
    [
      "/usr/bin/say",
      "-v",
      "Samantha",
      "--file-format=WAVE",
      "--data-format=LEI16@24000",
      "-o",
      path,
      prompt,
    ],
    { stderr: "pipe" },
  );
  if (!result.success) throw new Error("Synthetic clip unavailable");
  try {
    return readFileSync(path).toString("base64");
  } finally {
    unlinkSync(path);
  }
}

type Block = { at: number; pcm: string };
type AudioScore = {
  outcome: "matched" | "mismatch" | "unverified";
  heardMs?: number;
  finalCountMs?: number;
  earlierAudio?: boolean;
  internalPause?: boolean;
  wholeExact?: boolean;
};

export function numberOnly(text: string, n: number) {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/u, "");
  return normalized === String(n) || normalized === ["zero", "one", "two", "three"][n];
}

// An incoming track, decoded into 512-frame blocks at 16 kHz. Keep quiet
// before and after the answer for ASR. Never give it the expected word.
export function scoreAudio(
  blocks: Block[],
  sent: number,
  n: number,
  recognize: (pcm: Buffer) => string,
): AudioScore {
  const data = blocks.filter((b) => b.at >= sent);
  if (
    !Number.isFinite(sent) ||
    !data.length ||
    data.some((b, i) => !Number.isFinite(b.at) || (i > 0 && b.at < data[i - 1]!.at))
  )
    return { outcome: "unverified" };
  const decoded = data.map((b) => Buffer.from(b.pcm, "base64"));
  if (decoded.some((b) => b.length !== 1024)) return { outcome: "unverified" };
  const pcm = Buffer.concat(decoded);
  // Time the separated final utterance. A waiting cue can overlap the
  // callback and disappear entirely from whole-window recognition.
  let earlierAudio = false;
  let internalPause = false;
  let start = 0,
    last = -Infinity;
  for (let i = 0; i + 320 <= pcm.length; i += 320) {
    let energy = 0;
    for (let j = i; j < i + 320; j += 2) energy += pcm.readInt16LE(j) ** 2;
    if (energy / 160 < 150 ** 2) continue;
    if (i - last >= 320 * 30) {
      if (last - start >= 320 * 8) earlierAudio = true;
      start = i;
      internalPause = false;
    } else if (i - last >= 320 * 15) internalPause = true;
    last = i;
  }
  if (
    !Number.isFinite(last) ||
    start < 320 * 10 ||
    pcm.length - last < 320 * 100 ||
    last - start < 320 * 8
  )
    return { outcome: "unverified" };
  const offset = Math.max(0, start - 320 * 20);
  // An unavailable offline recognizer must not discard a completed live trial.
  const transcribe = (samples: Buffer) => {
    try {
      return recognize(samples);
    } catch {
      return "";
    }
  };
  const heard = transcribe(pcm.subarray(offset));
  if (!heard.trim()) return { outcome: "unverified", earlierAudio };
  if (!numberOnly(heard, n)) return { outcome: "mismatch", earlierAudio };
  // 14–28 quiet 10 ms frames can join a vocal cue and a number into one segment.
  // Even if ASR drops the cue, its onset cannot be assigned to the number.
  if (internalPause) return { outcome: "unverified", earlierAudio, internalPause };
  const onset = data[Math.floor(start / 1024)]!.at + (start % 1024) / 32;
  // A correct last word does not establish that it was the only answer.
  // Preserve its timing even when the complete answer cannot be verified.
  const whole = offset ? transcribe(pcm) : heard;
  const wholeExact = numberOnly(whole, n);
  const timing = { finalCountMs: Math.round(onset), earlierAudio, wholeExact };
  if (whole.trim() && !wholeExact) return { outcome: "mismatch", ...timing };
  if (!wholeExact || earlierAudio) return { outcome: "unverified", ...timing };
  return { outcome: "matched", heardMs: timing.finalCountMs, ...timing };
}

// Optional offline recognizer. Use an existing local installation and cached
// weights. Neither audio nor recognized words are written to the evidence.
function whisper(pcm: Buffer) {
  const python = process.env.COMPARISON_ASR_PYTHON;
  if (!python) throw new Error("Local recognizer required");
  const result = Bun.spawnSync(
    [
      python,
      "-c",
      `
import sys, numpy as np, mlx_whisper
x=np.frombuffer(sys.stdin.buffer.read(),dtype='<i2').astype(np.float32)/32768
r=mlx_whisper.transcribe(x,path_or_hf_repo="mlx-community/whisper-large-v3-turbo",language="en",temperature=0,verbose=None)
print(r["text"])
`,
    ],
    {
      env: { HOME: process.env.HOME, PATH: process.env.PATH, HF_HUB_OFFLINE: "1" },
      stdin: pcm,
      stderr: "pipe",
      stdout: "pipe",
      timeout: 30000,
    },
  );
  if (!result.success) throw new Error("Local recognition failed");
  return result.stdout.toString();
}

export function voiceTrial(
  meter: Meter,
  transport: typeof fetch,
  runtime: () => Session["runtime"],
) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || !process.env.COMPARISON_ASR_PYTHON) throw new Error("Voice setup missing");
  let call: FunctionCall | undefined;
  let decisions = 0,
    errors = 0,
    usage = 0;
  let activeSeconds: number | undefined, pausedSeconds: number | undefined;
  let settle: ReturnType<Meter["reserve"]> | undefined;
  let started = 0,
    sidebandClosed = false;
  const gateway = new OpenAiLiveGateway({
    apiKey,
    recordCalls: false,
    async socketFactory(url, options) {
      const Socket = WebSocket as unknown as new (
        url: string,
        options?: Bun.WebSocketOptions,
      ) => WebSocket;
      const socket = new Socket(url, options);
      socket.addEventListener("message", (e) => {
        try {
          const event = JSON.parse(String(e.data));
          if (event.type === "session.closed") {
            sidebandClosed = true;
            usage = event.usage?.seconds ?? usage;
          }
        } catch {
          /* The gateway handles malformed events. */
        }
      });
      return socket as unknown as { send(data: string): void; close(): void };
    },
    fetch: async (input, init) => {
      const url = String(input);
      if (init?.method !== "POST" || typeof init.body !== "string")
        throw new Error("Unexpected request");
      const body = JSON.parse(init.body);
      if (
        url === "https://api.openai.com/v1/live/sessions" &&
        !settle &&
        body.session.model === "gpt-live-1.1" &&
        !body.session.store &&
        body.session.idle_timeout_s === 12 &&
        body.session.wake_policy?.type === "speech"
      ) {
        settle = meter.reserve("live");
        started = performance.now();
      } else if (
        url === "https://api.openai.com/v1/decisions" &&
        body.model === "gpt-6-luna" &&
        init.body.length < 16000 &&
        decisions < 3
      ) {
        meter.reserve("decisions");
        decisions++;
      } else throw new Error("Unexpected voice route");
      return transport(input, { ...init, redirect: "error" });
    },
    async onFunctionCall(c) {
      if (c.name !== "delegate_to_operator" || call) throw new Error("Unexpected delegation");
      call = c;
      await runtime().handleOpenAiFunctionCall(c);
    },
    onTurn: (t) => runtime().recordVoiceTurn(t),
    onStandby: (t) => runtime().recordVoiceStandby(t),
    activeTask: (id) => runtime().activeTaskInstruction(id),
    onSidebandReconnected: (c) => runtime().handleOpenAiSidebandReconnected(c),
    onError: () => {
      errors++;
    },
    onUsage: (u) => {
      usage = u.seconds ?? usage;
      activeSeconds = u.activeSeconds ?? activeSeconds;
      pausedSeconds = u.pausedSeconds ?? pausedSeconds;
    },
  });

  async function run(session: Session, driver: OperatorDriver, n: number, clip: string) {
    const { ledger, sessionId, connectionEpoch, authorization } = session;
    const url = `http://127.0.0.1:${session.runtime.port}/v1/openai/calls`;
    const signal = (sdp: string) =>
      transport(url, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ sessionId, connectionEpoch, sdp }),
        signal: AbortSignal.timeout(20000),
        redirect: "error",
      });
    const browser = await launchPeer();
    const page = await browser.newPage().catch(async (error) => {
      await browser.close();
      throw error;
    });
    const watchdog = setTimeout(() => {
      gateway.closeCall(sessionId);
      void browser.close();
    }, 85000);
    let closing: ReturnType<typeof closePeer> | undefined;
    async function finish(from: number) {
      const result = await (closing ??= closePeer(page, from));
      if ((result.closed || sidebandClosed) && settle) {
        usage = result.seconds ?? usage;
        settle(
          Math.ceil(((Math.max(15, usage, (performance.now() - started) / 1000) + 2) * 50000) / 60),
        );
      }
      return result;
    }
    try {
      const offer = await openPeer(page);
      const response = await signal(offer);
      if (!response.ok) throw new Error("Signaling failed");
      const { answerSdp } = (await response.json()) as { answerSdp: string };
      await page.evaluate(async (sdp) => {
        await window.trial.peer.setRemoteDescription({ type: "answer", sdp });
      }, answerSdp);
      const end = await play(page, clip);
      const since = performance.now() - (Date.now() - end);
      const deadline = Date.now() + 35000;
      let sent: number | undefined;
      while (Date.now() < deadline) {
        const row = ledger.database
          .query<{ updated_at: string }, []>(
            "SELECT updated_at FROM delegations WHERE callback_state='sent'",
          )
          .get();
        if (row) sent = Date.parse(row.updated_at);
        if (sent && Date.now() - sent >= 8500) break;
        await Bun.sleep(100);
      }
      const result = await finish(end);
      const confirmed = result.closed || sidebandClosed;
      const events = ledger.replay(sessionId, 0).events;
      const taskId = events.find((e) => e.type === "TaskAccepted")?.taskId;
      const callback =
        call && taskId
          ? measureVoiceTurn(
              {
                database: ledger.database,
                sessionId,
                taskId,
                providerSessionId: call.providerSessionId,
                providerCallId: call.providerCallId,
                threadGeneration: 1,
                contextEpoch: 1,
              },
              driver,
              35000,
            )
          : undefined;
      const valid = callback?.outcome === "matched" && sent && sent > end;
      const transcript = result.words
        .filter((w) => w.at >= (sent ?? Infinity))
        .map((w) => w.text)
        .join("");
      const audio = valid
        ? scoreAudio(
            result.blocks.map((b) => ({ pcm: b.pcm, at: b.at - end })),
            sent! - end,
            n,
            whisper,
          )
        : undefined;
      const replies = events.filter(
        (e) => e.type === "AssistantTurnFinal" && e.source === "operator",
      );
      const reply = replies.at(-1);
      const operatorExact =
        reply?.type === "AssistantTurnFinal" && numberOnly(reply.payload.text, n);
      const terminal = events.find((e) => e.type === "TaskCompleted");
      return {
        since,
        report: {
          callback,
          operatorExact,
          replies: replies.length,
          completedMs: terminal ? Date.parse(terminal.createdAt) - end : null,
          callbackFromEndMs: sent ? sent - end : null,
          transcriptExact: numberOnly(transcript, n),
          transcriptFinalCount: numberOnly(transcript.trim().split(/\s+/u).at(-1) ?? "", n),
          audio,
          confirmed,
          liveSeconds: usage,
          activeSeconds,
          pausedSeconds,
          errors,
          decisions,
          blocks: result.blocks.length,
          words: result.words.length,
        },
      };
    } finally {
      if (!closing && started) await finish(Infinity).catch(() => {});
      clearTimeout(watchdog);
      gateway.closeCall(sessionId);
      await browser.close();
    }
  }
  return { gateway, run };
}

// Serialized by Playwright. No page navigation, user profile, device stream or audio output.
export async function openPeer(page: Page) {
  return page.evaluate(async () => {
    const peer = new RTCPeerConnection();
    const channel = peer.createDataChannel("oai-events");
    const audio = new AudioContext({
      sampleRate: 16000,
      sinkId: { type: "none" },
    } as AudioContextOptions);
    const mic = audio.createMediaStreamDestination();
    peer.addTrack(mic.stream.getAudioTracks()[0]!, mic.stream);
    await audio.resume();
    const blocks: Block[] = [];
    const words: { at: number; text: string }[] = [];
    let last = 0,
      closed = false,
      seconds: number | undefined;
    const started = Date.now();
    // Keep sending packets during gaps, as in the desktop synthetic microphone.
    const noise = audio.createBufferSource();
    noise.buffer = audio.createBuffer(1, 16000, 16000);
    const samples = noise.buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = (Math.random() * 2 - 1) * 0.001;
    noise.loop = true;
    noise.connect(mic);
    noise.start();
    channel.addEventListener("message", ({ data }) => {
      const event = JSON.parse(data);
      if (event.type === "session.closed") {
        closed = true;
        seconds = event.usage?.seconds;
      }
      if (event.type === "session.output_transcript.delta")
        words.push({ at: Date.now(), text: event.delta });
    });
    peer.addEventListener("track", ({ track }) => {
      const stream = new MediaStream([track]);
      const element = document.createElement("audio");
      element.muted = true;
      element.srcObject = stream;
      document.body.append(element);
      void element.play();
      const source = audio.createMediaStreamSource(stream);
      const sink = audio.createScriptProcessor(512, 1, 1);
      source.connect(sink).connect(audio.destination);
      sink.onaudioprocess = ({ inputBuffer }) => {
        const at = Date.now() - 32;
        const pcm = new Int16Array(512);
        const floats = inputBuffer.getChannelData(0);
        for (let i = 0; i < 512; i++) {
          pcm[i] = Math.round(32767 * Math.max(-1, Math.min(1, floats[i]!)));
          if (Math.abs(pcm[i]!) > 400) last = at;
        }
        blocks.push({ at, pcm: btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))) });
      };
    });
    Object.assign(window, {
      trial: {
        peer,
        channel,
        audio,
        mic,
        blocks,
        words,
        quiet: () => !!last && Date.now() - last > 1100,
        closed: () => closed,
        seconds: () => seconds,
        silent: () => !last && Date.now() - started > 4500,
      },
    });
    await peer.setLocalDescription(await peer.createOffer());
    return peer.localDescription!.sdp;
  });
}
async function play(page: Page, clip: string) {
  await page.waitForFunction(
    () =>
      window.trial.channel.readyState === "open" && (window.trial.quiet() || window.trial.silent()),
    null,
    { timeout: 15000 },
  );
  return page.evaluate(async (wav) => {
    const { audio, mic } = window.trial;
    const source = audio.createBufferSource();
    source.buffer = await audio.decodeAudioData(
      Uint8Array.from(atob(wav), (c) => c.charCodeAt(0)).buffer,
    );
    source.connect(mic);
    return new Promise<number>((resolve) => {
      source.addEventListener("ended", () => resolve(Date.now()));
      source.start();
    });
  }, clip);
}
export async function closePeer(page: Page, end: number) {
  return page.evaluate(async (from) => {
    const { blocks, words, closed, channel } = window.trial;
    if (channel.readyState === "open") channel.send(JSON.stringify({ type: "session.close" }));
    for (let i = 0; i < 100 && !closed(); i++) await new Promise((r) => setTimeout(r, 50));
    return {
      closed: closed(),
      seconds: window.trial.seconds(),
      blocks: blocks.filter((b) => b.at >= from),
      words: words.filter((w) => w.at >= from),
    };
  }, end);
}
declare global {
  interface Window {
    trial: {
      peer: RTCPeerConnection;
      channel: RTCDataChannel;
      audio: AudioContext;
      mic: MediaStreamAudioDestinationNode;
      blocks: Block[];
      words: { at: number; text: string }[];
      quiet(): boolean;
      closed(): boolean;
      seconds(): number | undefined;
      silent(): boolean;
    };
  }
}

export function launchPeer() {
  return chromium.launch({
    headless: true,
    env: { HOME: process.env.HOME!, PATH: process.env.PATH! },
    args: [
      "--disable-audio-output",
      "--mute-audio",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });
}
