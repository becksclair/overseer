/**
 * Records both sides of a call in the app page: the caller as sent into it, and the assistant as
 * the app received her for playback. Each buffer is placed by its own time on the system clock.
 *
 * Counting samples cannot date this audio. In a guest, a recorder built on an AudioWorklet fell to
 * half speed and lost what it missed, while the same call reached the provider whole. So the
 * buffers are read from the call's tracks directly, with no AudioContext, and each carries the time
 * the browser took it. The recording runs on the system clock from start to end. Where a track
 * delivered nothing there is silence, and it is reported as an interruption. Audio is never
 * stretched, repeated or moved to hide one.
 *
 * The times are of audio in the app. What a speaker adds after that is not measured.
 */

const RATE = 16_000;
/** Buffers closer to their expected time than this belong together; their times jitter that much. */
const JITTER_MS = 60;
/** Interruptions nearer to each other than this are reported as one broken segment. */
const SEGMENT_GAP_MS = 250;
/** The browser hands audio over in buffers this long, and dates them as a whole. */
const BUFFER_MS = 10;
/** A side may stop this long before the call is marked as ended: the app hangs up in steps. */
const HANG_UP_MS = 2_000;
/** Past this the epoch times would mislead more than they tell. */
const MAX_UNCERTAINTY_MS = 500;

/** Run before the call starts, so it misses nothing. Each voice joins as soon as it exists. */
export const START_CAPTURE = `(() => {
  if (typeof MediaStreamTrackProcessor !== "function")
    throw new Error("This build cannot read audio tracks");
  const side = () => ({ pcm: [], buffers: [], attachedAt: null, endedAt: null });
  const capture = (window.__capture = {
    sides: { caller: side(), assistant: side() },
    clock: [],
    errors: 0,
    startAt: performance.now(),
    endAt: null,
  });
  const read = async (each, track) => {
    // Ten seconds of buffers, so a busy page loses none. Any it did lose would show as a gap.
    const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1000 }).readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const { timestamp, numberOfFrames, numberOfChannels, sampleRate } = value;
      const mono = new Float32Array(numberOfFrames);
      const plane = new Float32Array(numberOfFrames);
      for (let channel = 0; channel < numberOfChannels; channel += 1) {
        value.copyTo(plane, { planeIndex: channel, format: "f32-planar" });
        for (let at = 0; at < numberOfFrames; at += 1) mono[at] += plane[at] / numberOfChannels;
      }
      value.close();
      const step = sampleRate / ${RATE};
      const samples = new Int16Array(Math.round(numberOfFrames / step));
      for (let at = 0; at < samples.length; at += 1) {
        const from = Math.floor(at * step);
        const to = Math.max(from + 1, Math.min(numberOfFrames, Math.floor((at + 1) * step)));
        let sum = 0;
        for (let index = from; index < to; index += 1) sum += mono[index];
        samples[at] = Math.max(-1, Math.min(1, sum / (to - from))) * 0x7fff;
      }
      each.pcm.push(new Uint8Array(samples.buffer));
      each.buffers.push([timestamp / 1000, samples.length, performance.now()]);
    }
    each.endedAt = performance.now();
  };
  const joining = setInterval(() => {
    const mic = window.overseerSyntheticMic;
    for (const [name, stream] of [["caller", mic?.stream], ["assistant", mic?.heard]]) {
      const each = capture.sides[name];
      const track = stream?.getAudioTracks()[0];
      if (each.attachedAt !== null || !track) continue;
      each.attachedAt = performance.now();
      read(each, track).catch(() => (capture.errors += 1));
    }
    if (Object.values(capture.sides).every((each) => each.attachedAt !== null)) clearInterval(joining);
  }, 10);
  const tick = () => capture.clock.push([Date.now(), performance.now()]);
  tick();
  setInterval(tick, 250);
})()`;

/** Everything captured since the last drain, as the page script that returns a `Drained`. */
export const DRAIN_CAPTURE = `(() => {
  const capture = window.__capture;
  if (!capture) return null;
  const drain = ({ pcm, buffers, attachedAt, endedAt }) => {
    let bytes = "";
    for (const chunk of pcm.splice(0)) bytes += String.fromCharCode(...chunk);
    return { pcm: btoa(bytes), buffers: buffers.splice(0), attachedAt, endedAt };
  };
  return {
    caller: drain(capture.sides.caller),
    assistant: drain(capture.sides.assistant),
    clock: capture.clock.splice(0),
    startAt: capture.startAt,
    endAt: capture.endAt,
    errors: capture.errors,
  };
})()`;

/** Lets the last buffers arrive and closes the recording. */
export const STOP_CAPTURE = `(async () => {
  const endAt = performance.now();
  await new Promise((done) => setTimeout(done, 300));
  window.__capture.endAt = endAt;
})()`;

/** `[taken, samples, read]`: when the browser took a buffer, its length, and when the page got it. */
type BufferTimes = [number, number, number];
type DrainedSide = {
  /** Base64 of 16-bit mono PCM at 16 kHz, for `buffers` in order. */
  pcm: string;
  buffers: BufferTimes[];
  attachedAt: number | null;
  endedAt: number | null;
};
/** Times are on the page's `performance.now()` clock; `clock` pairs it with `Date.now()`. */
export type Drained = {
  caller: DrainedSide;
  assistant: DrainedSide;
  clock: Array<[wall: number, page: number]>;
  startAt: number;
  endAt: number | null;
  errors: number;
};

/** A stretch one side was recorded in, in milliseconds from the start of the recording. */
export type Segment = {
  startMs: number;
  endMs: number;
  /** Interruptions too close together to list, and the silence they left. */
  breaks: number;
  missingMs: number;
  /** The furthest any buffer in it lies from the time the browser gave it. */
  uncertaintyMs: number;
};

export type ClientRecording = {
  /** Stereo: the caller left, the assistant right. */
  wav?: Uint8Array;
  audioStartMs: number | null;
  clockUncertaintyMs: number | null;
  /** Why the audio or its times are missing. */
  problem?: string;
  /** What is missing from audio whose times are still good. */
  interruption?: string;
  segments?: Record<SideName, Segment[]>;
  /** Numbers only, so a miss can be explained without keeping the audio elsewhere. */
  diagnostics: Record<string, unknown>;
};

const TONE_MS = 1_000;
/** A tone may be heard this much late or long; delivery through WebRTC takes a part of it. */
const TONE_LIMIT_MS = 250;

/**
 * A call with no provider, to prove the recording before paying for one: a tone from each side in
 * turn, every two seconds. The caller's comes from a graph like the app's synthetic microphone, and
 * the assistant's arrives over a WebRTC connection within the page and is played as the app plays
 * her. The window turns white for the caller's tone and blue for the assistant's, for the video.
 */
export const START_REHEARSAL = `(async () => {
  const voice = async () => {
    const context = new AudioContext();
    await context.resume();
    const destination = context.createMediaStreamDestination();
    // The synthetic microphone's noise floor. With nothing playing, a track delivers nothing.
    const noise = context.createBuffer(1, context.sampleRate, context.sampleRate);
    const samples = noise.getChannelData(0);
    for (let at = 0; at < samples.length; at += 1) samples[at] = (Math.random() * 2 - 1) * 0.001;
    const room = new AudioBufferSourceNode(context, { buffer: noise, loop: true });
    room.connect(destination);
    room.start();
    const level = new GainNode(context, { gain: 0.3 });
    level.connect(destination);
    return { context, level, room, stream: destination.stream };
  };
  const voices = { caller: await voice(), assistant: await voice() };
  const mic = (window.overseerSyntheticMic = { stream: voices.caller.stream, trace: [] });
  const [near, far] = [new RTCPeerConnection(), new RTCPeerConnection()];
  near.addEventListener("icecandidate", ({ candidate }) => candidate && far.addIceCandidate(candidate));
  far.addEventListener("icecandidate", ({ candidate }) => candidate && near.addIceCandidate(candidate));
  const connected = new Promise((done, fail) => {
    setTimeout(() => fail(new Error("The rehearsal call did not connect")), 15000);
    near.addEventListener("connectionstatechange", () => near.connectionState === "connected" && done());
  });
  const element = document.createElement("audio");
  near.addEventListener("track", ({ track }) => {
    element.srcObject = mic.heard = new MediaStream([track]);
    const { context } = voices.caller;
    context.createMediaElementSource(element).connect(context.destination);
    void element.play();
  });
  const [track] = voices.assistant.stream.getAudioTracks();
  far.addTrack(track, voices.assistant.stream);
  await far.setLocalDescription(await far.createOffer());
  await near.setRemoteDescription(far.localDescription);
  await near.setLocalDescription(await near.createAnswer());
  await far.setRemoteDescription(near.localDescription);
  await connected;
  const flash = document.createElement("div");
  Object.assign(flash.style, { position: "fixed", inset: "0", zIndex: "2147483647", background: "black" });
  document.body.append(flash);
  const tones = [];
  const timer = setInterval(() => {
    const side = tones.length % 2 ? "assistant" : "caller";
    const { context, level } = voices[side];
    const tone = new OscillatorNode(context, { frequency: side === "caller" ? 440 : 660 });
    tone.connect(level);
    tones.push({ side, at: Date.now() });
    tone.start();
    tone.stop(context.currentTime + ${TONE_MS / 1_000});
    flash.style.background = side === "caller" ? "white" : "blue";
    setTimeout(() => (flash.style.background = "black"), ${TONE_MS});
  }, 2000);
  // Kept on the page, so nothing still in use is collected.
  window.__rehearsal = { voices, near, far, element, tones, timer };
})()`;

/** Lets the last tone finish and returns every tone's side and start, in epoch milliseconds. */
export const STOP_REHEARSAL = `(async () => {
  const { tones, timer } = window.__rehearsal;
  clearInterval(timer);
  await new Promise((done) => setTimeout(done, ${TONE_MS + 800}));
  return tones;
})()`;

export type Tone = { side: SideName; at: number };
type Spans = Array<{ startMs: number; endMs: number }>;

/** Finds each tone in the recording and says how late it was heard and for how long. */
export function checkTones(
  tones: readonly Tone[],
  audioStartMs: number,
  heard: { user: Spans; assistant: Spans },
) {
  const found = tones.map(({ side, at }) => {
    const due = at - audioStartMs;
    const spans = side === "caller" ? heard.user : heard.assistant;
    const span = spans.find(({ startMs }) => Math.abs(startMs - due) <= TONE_LIMIT_MS);
    const lateMs = span ? span.startMs - due : null;
    const lengthMs = span ? span.endMs - span.startMs : null;
    const ok = lengthMs !== null && Math.abs(lengthMs - TONE_MS) <= TONE_LIMIT_MS;
    return { side, at, lateMs, lengthMs, ok };
  });
  const extra = heard.user.length + heard.assistant.length - tones.length;
  return { tones: found, ok: found.length > 0 && extra === 0 && found.every(({ ok }) => ok) };
}

const SIDES = ["caller", "assistant"] as const;
type SideName = (typeof SIDES)[number];

const median = (values: readonly number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
const most = (values: readonly number[]) => values.reduce((top, value) => Math.max(top, value), 0);
const least = (values: readonly number[]) =>
  values.reduce((low, value) => Math.min(low, value), Infinity);

/** Collects the drained pieces and turns them into one recording. */
export function clientCapture() {
  const pcm: Record<SideName, Buffer[]> = { caller: [], assistant: [] };
  const buffers: Record<SideName, BufferTimes[]> = { caller: [], assistant: [] };
  const clock: Drained["clock"] = [];
  let last: Drained | undefined;
  return {
    add(drained: Drained | null) {
      if (!drained) return;
      last = drained;
      for (const name of SIDES) {
        pcm[name].push(Buffer.from(drained[name].pcm, "base64"));
        for (const times of drained[name].buffers) buffers[name].push(times);
      }
      clock.push(...drained.clock);
    },
    /** `callEndedAt`, in epoch milliseconds, is when both sides may stop. */
    finish(callEndedAt?: number): ClientRecording {
      const miss = (problem: string, rest: Partial<ClientRecording> = {}): ClientRecording => ({
        diagnostics: {},
        ...rest,
        audioStartMs: null,
        clockUncertaintyMs: null,
        problem,
      });
      if (!last) return miss("Nothing was captured in the page");
      const { startAt, endAt, errors } = last;
      const toEpoch = median(clock.map(([wall, page]) => wall - page));
      const stopAt =
        endAt ??
        most(SIDES.flatMap((name) => buffers[name].slice(-1).map(([at, size]) => at + size / 16)));
      const length = Math.max(0, Math.round((stopAt - startAt) * 16));
      const callEndMs =
        callEndedAt === undefined ? undefined : callEndedAt - toEpoch - startAt - HANG_UP_MS;

      const placed = Object.fromEntries(
        SIDES.map((name) => [
          name,
          place(Buffer.concat(pcm[name]), buffers[name], startAt, length, callEndMs),
        ]),
      ) as Record<SideName, ReturnType<typeof place>>;
      const ticks = clock.slice(1).map(([, page], index) => page - clock[index]![1]);
      const clockErrorMs = Math.ceil(
        most(clock.map(([wall, page]) => Math.abs(wall - page - toEpoch))),
      );
      const diagnostics = {
        recordedMs: Math.round(length / 16),
        stopped: endAt !== null,
        readErrors: errors,
        clock: {
          readings: clock.length,
          largestErrorMs: clockErrorMs,
          // How late the page's own timer ran: a stalled page or guest, unlike a slow audio clock.
          longestPageStallMs: Math.round(Math.max(0, most(ticks) - 250)),
        },
        sides: Object.fromEntries(
          SIDES.map((name) => [
            name,
            {
              attachedMs: since(last![name].attachedAt, startAt),
              endedMs: since(last![name].endedAt, startAt),
              ...placed[name].diagnostics,
            },
          ]),
        ),
      };

      for (const name of SIDES) {
        if (last[name].attachedAt === null)
          return miss(`The ${name}'s voice never reached the page`, { diagnostics });
        // -40 dBFS, the level below which the analysis hears no speech either.
        if (placed[name].diagnostics.peak <= 330)
          return miss(`The ${name}'s side was captured silent`, { diagnostics });
      }
      const kept = {
        wav: stereoWav(placed.caller.samples, placed.assistant.samples),
        segments: { caller: placed.caller.segments, assistant: placed.assistant.segments },
        diagnostics,
      };
      const broken = SIDES.flatMap((name) => {
        const { interruptions, missingMs } = placed[name].diagnostics;
        return interruptions
          ? [`the ${name}'s side stopped ${interruptions} times for ${missingMs} ms in all`]
          : [];
      });
      if (errors) broken.push(`${errors} of the two tracks stopped being readable`);
      if (endAt === null) broken.push("the capture was cut short");
      const interruption = broken.length ? { interruption: broken.join("; ") } : {};
      if (clock.length < 4) return miss("Too few clock readings", { ...kept, ...interruption });
      for (const name of SIDES) {
        // Read before it was taken, or long after at best: the times are not on this page's clock.
        const { fastestReadMs } = placed[name].diagnostics;
        if (fastestReadMs < -BUFFER_MS || fastestReadMs > MAX_UNCERTAINTY_MS)
          return miss(`The ${name}'s buffers are not dated on the page's clock`, {
            ...kept,
            ...interruption,
          });
      }
      const clockUncertaintyMs =
        clockErrorMs +
        BUFFER_MS +
        most(SIDES.map((name) => placed[name].diagnostics.largestErrorMs)) +
        most(SIDES.map((name) => placed[name].diagnostics.readDriftMs));
      if (clockUncertaintyMs > MAX_UNCERTAINTY_MS)
        return miss("The audio times and the system clock disagree too much", {
          ...kept,
          ...interruption,
        });
      return {
        ...kept,
        ...interruption,
        audioStartMs: Math.round(toEpoch + startAt),
        clockUncertaintyMs,
      };
    },
  };
}

const since = (at: number | null, startAt: number) =>
  at === null ? null : Math.round(at - startAt);

/**
 * Lays one side's buffers out on the system clock. A buffer follows the one before it unless its own
 * time is clearly later; then it starts there and the silence before it is an interruption. One that
 * comes early still goes after the last, and how far off that puts it counts as uncertainty.
 */
function place(
  bytes: Buffer,
  buffers: readonly BufferTimes[],
  startAt: number,
  length: number,
  callEndMs = Infinity,
) {
  // Copied, because a Buffer may start at an odd address.
  const source = new Int16Array(new Uint8Array(bytes).buffer, 0, bytes.length >> 1);
  const samples = new Int16Array(length);
  const segments: Segment[] = [];
  const gaps: number[] = [];
  // Silence counts as missing only up to the hang-up, or the end of the recording.
  const untilMs = Math.min(callEndMs, length / 16);
  const missedMs = (fromMs: number, toMs: number) => {
    const missed = Math.min(toMs, untilMs) - fromMs;
    return missed > JITTER_MS ? missed : 0;
  };
  let read = 0;
  let next = 0;
  for (const [taken, size] of buffers) {
    const due = Math.round((taken - startAt) * 16);
    const gapMs = (due - next) / 16;
    let segment = segments.at(-1);
    const interrupted = segment !== undefined && gapMs > JITTER_MS;
    // What came after the recording's end is not in it.
    if ((!segment || interrupted ? due : next) >= length) break;
    if (interrupted) {
      const missed = missedMs(next / 16, due / 16);
      if (missed) gaps.push(missed);
      if (missed && gapMs < SEGMENT_GAP_MS) {
        segment!.breaks += 1;
        segment!.missingMs += missed;
      }
    }
    if (!segment || interrupted) next = Math.max(0, due);
    if (!segment || (interrupted && gapMs >= SEGMENT_GAP_MS)) {
      segment = { startMs: next / 16, endMs: 0, breaks: 0, missingMs: 0, uncertaintyMs: 0 };
      segments.push(segment);
    }
    const room = Math.max(0, Math.min(size, length - next));
    samples.set(source.subarray(read, read + room), next);
    segment.uncertaintyMs = Math.max(segment.uncertaintyMs, Math.abs(next - due) / 16);
    read += size;
    next += size;
    segment.endMs = Math.min(next, length) / 16;
  }
  const lastMs = next / 16;
  // Audio that stops for good before the call does is as much an interruption as a gap.
  const trailing = segments.length ? missedMs(lastMs, Infinity) : 0;
  if (trailing) gaps.push(trailing);
  for (const segment of segments)
    for (const key of ["startMs", "endMs", "missingMs", "uncertaintyMs"] as const)
      segment[key] = Math.round(segment[key]);
  return {
    samples,
    segments,
    diagnostics: {
      peak: source.reduce((top, sample) => Math.max(top, Math.abs(sample)), 0),
      firstMs: segments[0]?.startMs ?? null,
      lastMs: Math.round(lastMs),
      interruptions: gaps.length,
      missingMs: Math.round(gaps.reduce((sum, gap) => sum + gap, 0)),
      longestGapMs: Math.round(most(gaps)),
      largestErrorMs: most(segments.map(({ uncertaintyMs }) => uncertaintyMs)),
      ...readTimes(buffers),
      // 1 is real time. A steady 0.5 is a slow audio clock; single low values are stalls.
      paceByTenSeconds: pace(buffers),
    },
  };
}

/** How soon after it was taken the page got a buffer at best, and how much that best case moved. */
function readTimes(buffers: readonly BufferTimes[]) {
  // A window with few buffers has no best case worth the name.
  const full = windows(buffers).filter((each) => each.length >= 50);
  const best = (full.length ? full : [buffers]).map((each) =>
    least(each.map(([taken, , read]) => read - taken)),
  );
  return {
    fastestReadMs: buffers.length ? Math.round(least(best)) : 0,
    readDriftMs: buffers.length ? Math.ceil(most(best) - least(best)) : 0,
  };
}

/** Audio delivered per second of system time, over each full ten seconds. */
const pace = (buffers: readonly BufferTimes[]) =>
  windows(buffers)
    .slice(0, -1)
    .map(
      (each) => Math.round((each.reduce((sum, [, size]) => sum + size, 0) / RATE / 10) * 100) / 100,
    );

/** Buffers by the ten seconds they were taken in, without the windows that have none. */
function windows(buffers: readonly BufferTimes[]): BufferTimes[][] {
  const first = buffers[0]?.[0] ?? 0;
  const groups: BufferTimes[][] = [];
  for (const times of buffers) (groups[Math.floor((times[0] - first) / 10_000)] ??= []).push(times);
  return groups.filter(Boolean);
}

function stereoWav(left: Int16Array, right: Int16Array): Uint8Array {
  const wav = Buffer.alloc(44 + left.length * 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + left.length * 4, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(left.length * 4, 40);
  for (let frame = 0; frame < left.length; frame += 1) {
    wav.writeInt16LE(left[frame]!, 44 + frame * 4);
    wav.writeInt16LE(right[frame]!, 46 + frame * 4);
  }
  return wav;
}
