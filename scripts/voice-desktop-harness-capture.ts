/**
 * Records both sides of a call in the app page, as the caller sent it and as it arrived there to be
 * played, on one audio clock whose start is known in epoch milliseconds.
 *
 * The provider's own recording is made at its end of the network and says nothing about when it
 * began, so it cannot date what the caller heard. Here both voices enter one AudioContext. A click
 * put into the capture alone, never into the call, marks a known time on that context's clock at
 * each end: the first gives the recording's origin, and the distance to the second proves that
 * nothing was lost in between. Reading that clock and Date.now() together throughout gives the
 * origin in epoch milliseconds and shows how far the two ever disagreed.
 */

/** The app's capture worklet, which needs no extra file in the page, writes mono 16 kHz PCM. */
const WORKLET = { url: "./dist/gemini-audio-worklet.js", name: "overseer-gemini-capture" };
const RATE = 16_000;
/** The voices are let in this long after the first click and shut out this long before the last. */
const GUARD_S = 0.05;
/** Louder than anything else inside the guard, which is silent. */
const CLICK_LEVEL = 16_000;
/** Past this the epoch times would mislead more than they tell. */
const MAX_UNCERTAINTY_MS = 500;

/** Run before the call starts, so it misses nothing. Each voice joins as soon as it exists. */
export const START_CAPTURE = `(async () => {
  const context = new AudioContext();
  await context.resume();
  await context.audioWorklet.addModule(${JSON.stringify(WORKLET.url)});
  const errors = [];
  const side = () => {
    const recorder = new AudioWorkletNode(context, ${JSON.stringify(WORKLET.name)}, {
      channelCount: 1,
      channelCountMode: "explicit",
    });
    const chunks = [];
    recorder.port.addEventListener("message", (event) => chunks.push(new Uint8Array(event.data)));
    recorder.port.start();
    recorder.addEventListener("processorerror", () => errors.push("recorder"));
    // The worklet skips an input with nothing connected, which would drop time. This never ends.
    const silence = new ConstantSourceNode(context, { offset: 0 });
    silence.connect(recorder);
    silence.start();
    const gate = new GainNode(context, { gain: 0 });
    gate.connect(recorder);
    // It writes no output; a connected node is one the context keeps running.
    recorder.connect(context.destination);
    return { recorder, silence, gate, chunks, source: undefined };
  };
  const sides = { caller: side(), assistant: side() };
  const click = (at) => {
    const pulse = new AudioBuffer({ length: Math.ceil(context.sampleRate * 0.005), sampleRate: context.sampleRate });
    pulse.getChannelData(0).fill(0.9);
    const source = new AudioBufferSourceNode(context, { buffer: pulse });
    for (const { recorder } of Object.values(sides)) source.connect(recorder);
    source.start(at);
  };
  const startAt = context.currentTime + 0.2;
  click(startAt);
  for (const { gate } of Object.values(sides)) gate.gain.setValueAtTime(1, startAt + ${GUARD_S});
  const anchors = [];
  const anchor = () =>
    anchors.push({ wall: Date.now(), context: context.currentTime, latency: context.outputLatency || 0 });
  setInterval(anchor, 250);
  setInterval(() => {
    const mic = window.overseerSyntheticMic;
    for (const [name, stream] of [["caller", mic?.stream], ["assistant", mic?.heard]]) {
      const each = sides[name];
      if (each.source || !stream) continue;
      // Kept here: a source nothing refers to can be collected, and then it goes silent.
      each.source = context.createMediaStreamSource(stream);
      each.source.connect(each.gate);
    }
  }, 10);
  window.__capture = { context, sides, anchors, errors, startAt, endAt: null, click };
})()`;

/** Everything captured since the last drain, as the page script that returns a `Drained`. */
export const DRAIN_CAPTURE = `(() => {
  const capture = window.__capture;
  if (!capture) return null;
  const pcm = ({ chunks }) => {
    let bytes = "";
    for (const chunk of chunks.splice(0)) bytes += String.fromCharCode(...chunk);
    return btoa(bytes);
  };
  return {
    caller: pcm(capture.sides.caller),
    assistant: pcm(capture.sides.assistant),
    anchors: capture.anchors.splice(0),
    startAt: capture.startAt,
    endAt: capture.endAt,
    attached: Object.keys(capture.sides).filter((name) => capture.sides[name].source),
    errors: capture.errors.length,
    contextRate: capture.context.sampleRate,
    contextState: capture.context.state,
  };
})()`;

/** Puts in the closing click and waits for it to be captured. */
export const STOP_CAPTURE = `(async () => {
  const { context, sides, click } = window.__capture;
  const endAt = context.currentTime + 0.2;
  for (const { gate } of Object.values(sides)) gate.gain.setValueAtTime(0, endAt - ${GUARD_S});
  click(endAt);
  window.__capture.endAt = endAt;
  // By the audio clock, which a busy guest can hold back, but not for ever.
  const giveUp = Date.now() + 5_000;
  while (context.currentTime < endAt + 0.4 && Date.now() < giveUp)
    await new Promise((done) => setTimeout(done, 50));
})()`;

type Anchor = { wall: number; context: number; latency: number };
export type Drained = {
  caller: string;
  assistant: string;
  anchors: Anchor[];
  startAt: number;
  endAt: number | null;
  attached: string[];
  errors: number;
  contextRate: number;
  contextState: string;
};

export type ClientRecording = {
  /** Stereo: the caller left, the assistant right. Absent when the capture is not whole. */
  wav?: Uint8Array;
  audioStartMs: number | null;
  clockUncertaintyMs: number | null;
  /** Why the audio or its times are missing. */
  problem?: string;
  /** Numbers only, so a miss can be explained without keeping the audio elsewhere. */
  diagnostics: Record<string, unknown>;
};

const median = (values: readonly number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** Collects the drained pieces and turns them into one recording. */
export function clientCapture() {
  const pieces = { caller: [] as Buffer[], assistant: [] as Buffer[] };
  const anchors: Anchor[] = [];
  let last: Drained | undefined;
  return {
    add(drained: Drained | null) {
      if (!drained) return;
      last = drained;
      for (const side of ["caller", "assistant"] as const)
        pieces[side].push(Buffer.from(drained[side], "base64"));
      anchors.push(...drained.anchors);
    },
    finish(): ClientRecording {
      if (!last)
        return {
          audioStartMs: null,
          clockUncertaintyMs: null,
          problem: "Nothing was captured in the page",
          diagnostics: {},
        };
      const { startAt, endAt, attached, errors, contextRate, contextState } = last;
      const sides = (["caller", "assistant"] as const).map((name) => {
        const bytes = Buffer.concat(pieces[name]);
        // Copied, because a Buffer may start at an odd address.
        const samples = new Int16Array(new Uint8Array(bytes).buffer, 0, bytes.length >> 1);
        return Object.assign(between(samples, endAt !== null), { name });
      });
      const clock = epochClock(anchors, startAt);
      const expected = endAt === null ? null : Math.round((endAt - startAt) * RATE);
      const diagnostics = {
        contextRate,
        contextState,
        workletErrors: errors,
        startMarker: sides.every(({ start }) => start !== undefined),
        endMarker: endAt !== null && sides.every(({ end }) => end !== undefined),
        expectedMs: expected === null ? null : Math.round(expected / 16),
        sides: Object.fromEntries(
          sides.map(({ name, samples, start, end, voiced }) => [
            name,
            {
              attached: attached.includes(name),
              capturedMs: Math.round(samples.length / 16),
              betweenMarkersMs:
                start === undefined || end === undefined ? null : Math.round((end - start) / 16),
              peak: voiced.reduce((top, sample) => Math.max(top, Math.abs(sample)), 0),
            },
          ]),
        ),
        clock: clock && {
          readings: anchors.length,
          largestErrorMs: clock.largestErrorMs,
          driftMs: clock.driftMs,
          outputLatencyMs: clock.outputLatencyMs,
        },
      };
      const miss = (problem: string, wav?: Uint8Array): ClientRecording => ({
        ...(wav && { wav }),
        audioStartMs: null,
        clockUncertaintyMs: null,
        problem,
        diagnostics,
      });

      for (const { name, start, voiced } of sides) {
        if (!attached.includes(name)) return miss(`The ${name}'s voice never reached the page`);
        if (start === undefined) return miss(`The ${name}'s start marker is missing`);
        // -40 dBFS, the level below which the analysis hears no speech either.
        if (!voiced.some((sample) => Math.abs(sample) > 330))
          return miss(`The ${name}'s side was captured silent`);
      }
      if (expected !== null)
        for (const { name, start, end } of sides) {
          if (end === undefined) return miss(`The ${name}'s end marker is missing`);
          // 10 ms: the clicks land on whole audio blocks, which are under 3 ms.
          if (Math.abs(end - start! - expected) > RATE / 100)
            return miss(`The ${name}'s side does not span the time between its markers`);
        }
      const wav = stereoWav(sides[0]!.voiced, sides[1]!.voiced);
      // Cut short, the recording is worth keeping, but nothing proves it kept time.
      if (expected === null) return miss("The capture stopped before its end marker", wav);
      if (!clock) return miss("Too few clock readings", wav);
      const clockUncertaintyMs = clock.largestErrorMs + clock.outputLatencyMs;
      if (clockUncertaintyMs > MAX_UNCERTAINTY_MS)
        return miss("The audio clock and the system clock disagree too much", wav);
      return { wav, audioStartMs: clock.audioStartMs, clockUncertaintyMs, diagnostics };
    },
  };
}

const loud = (sample: number) => Math.abs(sample) >= CLICK_LEVEL;

/** The samples from the start marker on, with both markers and the silence around them cleared. */
function between(samples: Int16Array, ended: boolean) {
  const guard = GUARD_S * RATE;
  // The first click is due 200 ms in. Anything much later is a voice, not the marker.
  const first = samples.subarray(0, 2 * RATE).findIndex(loud);
  if (first < 0) return { samples, start: undefined, end: undefined, voiced: new Int16Array() };
  let end: number | undefined;
  if (ended) {
    // The capture runs on for half a second after the last click, in silence.
    const from = Math.max(first + guard, samples.length - 2 * RATE);
    const lastLoud = samples.subarray(from).findLastIndex(loud);
    if (lastLoud >= 0) {
      end = from + lastLoud;
      while (end > from && loud(samples[end - 1]!)) end -= 1;
    }
  }
  const voiced = samples.slice(first, end);
  voiced.fill(0, 0, guard);
  return { samples, start: first, end, voiced };
}

/** Where a moment on the audio clock falls in epoch time, and how well the two clocks agree. */
function epochClock(anchors: readonly Anchor[], startAt: number) {
  if (anchors.length < 4) return undefined;
  const offsets = anchors.map(({ wall, context }) => wall - context * 1_000);
  const offset = median(offsets);
  const edge = Math.max(1, Math.floor(offsets.length / 10));
  return {
    audioStartMs: Math.round(offset + startAt * 1_000),
    // The worst reading, not a typical one: a clock that steps or drifts has to show here.
    largestErrorMs: Math.ceil(
      offsets.reduce((worst, each) => Math.max(worst, Math.abs(each - offset)), 0),
    ),
    driftMs: Math.round(median(offsets.slice(-edge)) - median(offsets.slice(0, edge))),
    // How much later than it is captured a sound may leave the speakers.
    outputLatencyMs: Math.ceil(
      anchors.reduce((most, { latency }) => Math.max(most, latency), 0) * 1_000,
    ),
  };
}

function stereoWav(left: Int16Array, right: Int16Array): Uint8Array {
  const frames = Math.min(left.length, right.length);
  const wav = Buffer.alloc(44 + frames * 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + frames * 4, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 4, 40);
  for (let frame = 0; frame < frames; frame += 1) {
    wav.writeInt16LE(left[frame]!, 44 + frame * 4);
    wav.writeInt16LE(right[frame]!, 46 + frame * 4);
  }
  return wav;
}
