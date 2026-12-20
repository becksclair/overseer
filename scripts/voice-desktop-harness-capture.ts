/**
 * Records the caller with a local timing marker and the assistant as received for playback.
 * Each buffer is placed by its own time on the system clock.
 *
 * Counting samples cannot date this audio. In a guest, a recorder built on an AudioWorklet fell to
 * half speed and lost what it missed, while the same call reached the provider whole. So the
 * buffers are read from the call's tracks directly, with no AudioContext, and each carries the time
 * the browser took it. The recording runs on the system clock from start to end. Where a track
 * paused there is silence of the same length, at the buffer where it paused. Audio is never
 * stretched, repeated or moved to hide one.
 *
 * A pause is reported with what is known of the audio around it: every sample is there (the track
 * was only held up), some are lost, or neither can be shown. Only the first is not missing audio.
 *
 * The times are of audio in the app. What a speaker adds after that is not measured.
 */
import {
  closeSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

const RATE = 16_000;
/** A side that stops this much before the call does has stopped early. */
const JITTER_MS = 60;
/** Half a buffer: a smaller lasting shift in the buffers' times is neither a pause nor a loss. */
const SHIFT_MS = 5;
/** A buffer is late, not held up, when the ones this soon after it make up for it. */
const SETTLE_MS = 500;
/** More pause than this in ten seconds is a slow audio clock, even with every sample there. */
const SLOW_MS = 200;
/** Pauses on the two sides this close together are one stall of the audio clock they share. */
const SHARED_MS = 25;
/** Pauses shorter than this do not split a segment. A longer one is heard as a break in speech. */
const SEGMENT_GAP_MS = 250;
/** The browser hands audio over in buffers this long, and dates them as a whole. */
const BUFFER_MS = 10;
/** A side may stop this long before the call is marked as ended: the app hangs up in steps. */
const HANG_UP_MS = 2_000;
/** Past this the epoch times would mislead more than they tell. */
const MAX_UNCERTAINTY_MS = 500;

const LOOPBACK = `async (near, far, context, element, stream, receive) => {
  near.addEventListener("icecandidate", ({ candidate }) => candidate && far.addIceCandidate(candidate));
  far.addEventListener("icecandidate", ({ candidate }) => candidate && near.addIceCandidate(candidate));
  let timeout;
  const deadline = new Promise((_, fail) => {
    timeout = setTimeout(() => fail(new Error("Local audio did not connect")), 15000);
  });
  const connected = new Promise((done) => {
    near.addEventListener("connectionstatechange", () => near.connectionState === "connected" && done());
  });
  const playing = new Promise((done, fail) => {
    near.addEventListener("track", ({ track }) => {
      try {
        element.srcObject = new MediaStream([track]);
        receive(element.srcObject);
        context.createMediaElementSource(element).connect(context.destination);
        done(element.play());
      } catch (error) {
        fail(error);
      }
    });
  });
  far.addTrack(stream.getAudioTracks()[0], stream);
  const connect = async () => {
    await far.setLocalDescription(await far.createOffer());
    await near.setRemoteDescription(far.localDescription);
    await near.setLocalDescription(await near.createAnswer());
    await far.setRemoteDescription(near.localDescription);
  };
  try {
    await Promise.race([deadline, Promise.all([connected, playing, connect()])]);
  } finally {
    clearTimeout(timeout);
  }
}`;

/**
 * In the guest, starting WebRTC playout stalled both tracks in their first few buffers.
 * Starting just Web Audio did not fix that. Run digital silence through a local peer pair
 * before starting either voice. These tracks never belong to the call or its recorder.
 */
export const PRIME_PLAYBACK = `(async () => {
  const started = performance.now();
  const context = new AudioContext();
  const source = new ConstantSourceNode(context, { offset: 0 });
  const sink = context.createMediaStreamDestination();
  const element = document.createElement("audio");
  const near = new RTCPeerConnection();
  const far = new RTCPeerConnection();
  const release = () => {
    delete window.releaseSyntheticPlayback;
    source.stop();
    element.pause();
    element.srcObject = null;
    near.close();
    far.close();
    sink.stream.getAudioTracks()[0].stop();
    void context.close();
  };
  source.connect(sink);
  source.start();
  try {
    await context.resume();
    await (${LOOPBACK})(near, far, context, element, sink.stream, () => {});
    // A connected peer can still have no output. After the first positive reading,
    // wait for another device pipeline's worth of playout. Chromium updates the
    // output latency as the device starts, so use the latest estimate.
    let first, played;
    do {
      if (performance.now() - started > 15000) throw new Error("Local audio did not play");
      await new Promise((done) => setTimeout(done, ${BUFFER_MS}));
      const stats = [...(await near.getStats()).values()].find(({type}) => type === "inbound-rtp");
      played = stats?.totalSamplesDuration ?? 0;
      if (played > 0) first ??= played;
    } while (!first || played <= first || played - first < context.baseLatency + context.outputLatency);
    window.releaseSyntheticPlayback = release;
    return {
      sampleRate: context.sampleRate,
      baseLatencyMs: context.baseLatency * 1000,
      outputLatencyMs: context.outputLatency * 1000,
      playedMs: played * 1000,
      elapsedMs: performance.now() - started,
    };
  } catch (error) {
    release();
    throw error;
  }
})()`;

/** Run before the call starts, so it misses nothing. Each voice joins as soon as it exists. */
export const START_CAPTURE = `(() => {
  if (typeof MediaStreamTrackProcessor !== "function")
    throw new Error("This build cannot read audio tracks");
  const side = () => ({ pcm: [], buffers: [], attachedAt: null, endedAt: null });
  const capture = (window.__capture = {
    sides: { caller: side(), assistant: side() },
    clock: [],
    playout: [],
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
  // Only the local recording needs the repeating marker used by judgeByNoise.
  // Tap the caller on the same audio clock, before the call's opening buffer.
  const markedCaller = (source) => {
    const { context } = source;
    const destination = context.createMediaStreamDestination();
    source.connect(destination);
    const noise = context.createBuffer(1, context.sampleRate, context.sampleRate);
    const samples = noise.getChannelData(0);
    for (let at = 0; at < samples.length; at += 1) samples[at] = (Math.random() * 2 - 1) * 0.001;
    const room = new AudioBufferSourceNode(context, { buffer: noise, loop: true });
    room.connect(destination);
    room.start();
    capture.stopMarker = () => {
      room.stop();
      source.disconnect(destination);
      destination.stream.getTracks().forEach(track => track.stop());
    };
    return destination.stream;
  };
  const joining = setInterval(() => {
    const mic = window.overseerSyntheticMic;
    if (mic?.recordingSource && !capture.callerStream)
      capture.callerStream = markedCaller(mic.recordingSource);
    for (const [name, stream] of [["caller", capture.callerStream], ["assistant", mic?.heard]]) {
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
  // The app keeps its connection to itself, so note each one as it is answered.
  const connections = new Set();
  const { setRemoteDescription } = RTCPeerConnection.prototype;
  RTCPeerConnection.prototype.setRemoteDescription = function (...answer) {
    connections.add(this);
    return setRemoteDescription.apply(this, answer);
  };
  const receiverOf = (track) =>
    [...connections].flatMap((each) => each.getReceivers()).find((each) => each.track === track);
  let asking = false;
  setInterval(async () => {
    const receiver = receiverOf(window.overseerSyntheticMic?.heard?.getAudioTracks()[0]);
    if (asking || !receiver) return;
    asking = true;
    try {
      const stats = [...(await receiver.getStats()).values()].find(({ type }) => type === "inbound-rtp");
      if (!stats?.totalSamplesReceived) return;
      window.releaseSyntheticPlayback?.();
      const ms = (samples = 0) => (samples * stats.totalSamplesDuration * 1000) / stats.totalSamplesReceived;
      capture.playout.push([
        stats.timestamp,
        stats.totalSamplesDuration * 1000,
        ms(stats.concealedSamples - stats.silentConcealedSamples),
        ms(stats.removedSamplesForAcceleration),
        ms(stats.insertedSamplesForDeceleration),
        // Apart, since one can make up for the other, and null when the browser does not say.
        stats.packetsLost ?? null,
        stats.packetsDiscarded ?? null,
        stats.packetsReceived ?? null,
      ]);
    } catch {
      // Without readings a pause stays unproven.
    } finally {
      asking = false;
    }
    // Not a multiple of the buffer length, so the readings do not all fall on the same edge.
  }, 93);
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
    playout: capture.playout.splice(0),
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
  window.__capture.stopMarker?.();
  // A cancelled or failed call may not have received any playout statistics.
  window.releaseSyntheticPlayback?.();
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
/**
 * What WebRTC says it has played of the assistant so far, in milliseconds: in all, made up for
 * audio that never came, cut to catch up, and added to wait. Then the packets the network lost, those
 * that came and were thrown away (too late, for one), and those that came. Null is not known.
 */
type Playout = [
  wall: number,
  played: number,
  concealed: number,
  removed: number,
  inserted: number,
  packetsLost: number | null,
  packetsDiscarded: number | null,
  packetsReceived: number | null,
];
const PLAYOUT_FIELDS = [
  "wall",
  "played",
  "concealed",
  "removed",
  "inserted",
  "packetsLost",
  "packetsDiscarded",
  "packetsReceived",
] as const;
/** Times are on the page's `performance.now()` clock; `clock` pairs it with `Date.now()`. */
export type Drained = {
  caller: DrainedSide;
  assistant: DrainedSide;
  clock: Array<[wall: number, page: number]>;
  playout: Playout[];
  startAt: number;
  endAt: number | null;
  errors: number;
};

/** A stretch one side was recorded in, in milliseconds from the start of the recording. */
export type Segment = {
  startMs: number;
  endMs: number;
  /** Pauses within it, the silence they left, and how much of that is not shown to be harmless. */
  breaks: number;
  pausedMs: number;
  missingMs: number;
  /** The furthest any buffer in it lies from the time the browser gave it. */
  uncertaintyMs: number;
};

/** Where one side's delivery paused, in milliseconds from the start of the recording. */
export type Pause = {
  startMs: number;
  ms: number;
  /** `present`: nothing is missing around it. `unproven` is treated as missing. */
  samples: "present" | "lost" | "unproven";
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
  pauses?: Record<SideName, Pause[]>;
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
 * Along the bottom a mark keeps moving beside the number of the cycle, as a screen in use would:
 * once the app's own animation rests, a video can miss the single change that a flash then is.
 */
export const START_REHEARSAL = `(async () => {
  const voice = async () => {
    const context = new AudioContext();
    await context.resume();
    const destination = context.createMediaStreamDestination();
    const silence = new ConstantSourceNode(context, { offset: 0 });
    silence.connect(destination);
    silence.start();
    const level = new GainNode(context, { gain: 0.3 });
    level.connect(destination);
    return { context, level, silence, stream: destination.stream };
  };
  const voices = { caller: await voice(), assistant: await voice() };
  const mic = (window.overseerSyntheticMic = { recordingSource: voices.caller.level, trace: [] });
  const [near, far] = [new RTCPeerConnection(), new RTCPeerConnection()];
  const element = document.createElement("audio");
  await (${LOOPBACK})(near, far, voices.caller.context, element, voices.assistant.stream,
    (stream) => { mic.heard = stream; });
  const flash = document.createElement("div");
  Object.assign(flash.style, { position: "fixed", inset: "0", zIndex: "2147483647", background: "black" });
  const strip = document.createElement("div");
  Object.assign(strip.style, { position: "absolute", left: "0", right: "0", bottom: "0", height: "40px", background: "black", color: "white", font: "24px/40px monospace", paddingLeft: "8px" });
  const mark = document.createElement("div");
  Object.assign(mark.style, { position: "absolute", left: "100px", top: "10px", width: "20px", height: "20px", background: "lime" });
  const label = document.createTextNode("0");
  strip.append(label, mark);
  flash.append(strip);
  document.body.append(flash);
  const tones = [];
  // What the window should show, and the moments to note once a frame has shown it.
  let wanted = { color: "black", cycle: 0 };
  let shown = wanted;
  let drawn;
  let previous;
  const motion = { frames: 0, longestGapMs: 0 };
  const draw = (frameAt) => {
    requestAnimationFrame(draw);
    // A next frame means the last one is done.
    if (drawn) drawn.tone[drawn.moment] = drawn.at;
    drawn = undefined;
    if (previous !== undefined) motion.longestGapMs = Math.max(motion.longestGapMs, frameAt - previous);
    previous = frameAt;
    motion.frames += 1;
    mark.style.transform = "translateX(" + ((frameAt / 5) % 200) + "px)";
    if (shown === wanted) return;
    shown = wanted;
    flash.style.background = shown.color;
    label.data = String(shown.cycle);
    const at = Date.now() - performance.now() + frameAt;
    drawn = { tone: tones[shown.cycle - 1], moment: shown.color === "black" ? "clearedAt" : "drawnAt", at };
  };
  requestAnimationFrame(draw);
  const timer = setInterval(() => {
    const side = tones.length % 2 ? "assistant" : "caller";
    const { context, level } = voices[side];
    const tone = new OscillatorNode(context, { frequency: side === "caller" ? 440 : 660 });
    tone.connect(level);
    const cycle = tones.length + 1;
    tones.push({ cycle, side, at: Date.now(), drawnAt: null, clearedAt: null });
    tone.start();
    tone.stop(context.currentTime + ${TONE_MS / 1_000});
    wanted = { color: side === "caller" ? "white" : "blue", cycle };
    setTimeout(() => (wanted = { color: "black", cycle }), ${TONE_MS});
  }, 2000);
  // Kept on the page, so nothing still in use is collected.
  window.__rehearsal = { voices, near, far, element, tones, motion, timer };
})()`;

/** Lets the last tone finish and returns every tone, and how steadily the window was drawn. */
export const STOP_REHEARSAL = `(async () => {
  const { tones, motion, timer } = window.__rehearsal;
  clearInterval(timer);
  await new Promise((done) => setTimeout(done, ${TONE_MS + 800}));
  return { tones, motion };
})()`;

/** Times are in epoch milliseconds. */
export type Tone = {
  /** Counts from 1, and is on screen from this tone's flash to the next. */
  cycle: number;
  side: SideName;
  at: number;
  /** The frames the page drew the flash and its end in, or null if it never did. */
  drawnAt: number | null;
  clearedAt: number | null;
};
export type Rehearsal = { tones: Tone[]; motion: { frames: number; longestGapMs: number } };
type Spans = Array<{ startMs: number; endMs: number }>;

/** Finds each tone in the recording and says how late it was heard and for how long. */
export function checkTones(
  tones: readonly Tone[],
  audioStartMs: number,
  heard: { user: Spans; assistant: Spans },
) {
  const found = tones.map((tone) => {
    const { side, at } = tone;
    const due = at - audioStartMs;
    const spans = side === "caller" ? heard.user : heard.assistant;
    const span = spans.find(({ startMs }) => Math.abs(startMs - due) <= TONE_LIMIT_MS);
    const lateMs = span ? span.startMs - due : null;
    const lengthMs = span ? span.endMs - span.startMs : null;
    const ok = lengthMs !== null && Math.abs(lengthMs - TONE_MS) <= TONE_LIMIT_MS;
    return Object.assign({}, tone, { lateMs, lengthMs, ok });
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
  const playout: Playout[] = [];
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
      playout.push(...drained.playout);
    },
    /**
     * When everything arrived, with no audio: what `finish` judged the pauses by. Buffers and
     * clock readings are on the page's clock; the playout readings start with epoch milliseconds.
     */
    timing: () => ({
      startAt: last?.startAt ?? null,
      endAt: last?.endAt ?? null,
      bufferFields: ["taken", "samples", "read"],
      buffers,
      clockFields: ["wall", "page"],
      clock,
      playoutFields: [...PLAYOUT_FIELDS],
      playout,
    }),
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

      const onPage = playout.map((reading) => reading.with(0, reading[0] - toEpoch) as Playout);
      const put = (name: SideName, judge: Judge) =>
        place(Buffer.concat(pcm[name]), buffers[name], startAt, length, judge, callEndMs);
      const placed: Record<SideName, ReturnType<typeof place>> = {
        caller: put("caller", judgeByNoise),
        assistant: put("assistant", (shifts) => judgeByPlayout(shifts, buffers.assistant, onPage)),
      };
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
          pageStalls: ticks.flatMap((tick, index) =>
            tick >= 300
              ? [{ atMs: since(clock[index]![1], startAt), ms: Math.round(tick - 250) }]
              : [],
          ),
        },
        // Already in what she sounded like in the app, so it is not missing from the recording.
        playout: playoutTotals(onPage, startAt),
        sharedPauses: sharedPauses(placed.caller.pauses, placed.assistant.pauses),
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
        pauses: { caller: placed.caller.pauses, assistant: placed.assistant.pauses },
        diagnostics,
      };
      const broken = SIDES.flatMap((name) => {
        const { lost, unproven, missingMs, pausedMs, longestGapMs, slowestMs, stoppedEarlyMs } =
          placed[name].diagnostics;
        const side = `the ${name}'s side`;
        return [
          lost ? `${side} lost audio at ${lost} pauses` : "",
          unproven ? `${side} paused ${unproven} times with no proof that nothing was lost` : "",
          lost || unproven ? `${side} is missing up to ${missingMs} ms` : "",
          stoppedEarlyMs ? `${side} stopped ${stoppedEarlyMs} ms before the call did` : "",
          longestGapMs >= SEGMENT_GAP_MS || slowestMs > SLOW_MS
            ? `${side} ran slow, with pauses of ${pausedMs} ms in all and up to ${longestGapMs} ms`
            : "",
        ].filter(Boolean);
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

/** A lasting shift in one side's times: before which sample, when that was due, and by how much. */
type Shift = { index: number; dueMs: number; ms: number };
type Verdict = Pause["samples"];
type Judge = (shifts: readonly Shift[], source: Int16Array) => Verdict[];

/** Where each buffer belongs: the samples before it, and how far behind them its own time is. */
function offsets(buffers: readonly BufferTimes[], startAt: number) {
  let index = 0;
  return buffers.map(([taken, size]) => {
    const each = { index, size, behindMs: taken - startAt - index / 16 };
    index += size;
    return each;
  });
}

/**
 * Lays one side's buffers out on the system clock. Times come late now and then, so a buffer is held
 * up only as far as it and all those soon after it are. Then there is silence before it. A buffer
 * whose time disagrees with its place counts as uncertainty.
 */
function place(
  bytes: Buffer,
  buffers: readonly BufferTimes[],
  startAt: number,
  length: number,
  judge: Judge,
  callEndMs = Infinity,
) {
  // Copied, because a Buffer may start at an odd address.
  const source = new Int16Array(new Uint8Array(bytes).buffer, 0, bytes.length >> 1);
  const samples = new Int16Array(length);
  const timed = offsets(buffers, startAt);
  const steady = (from: number) => {
    let lowest = Infinity;
    const until = buffers[from]![0] + SETTLE_MS;
    for (let at = from; at < buffers.length && buffers[at]![0] <= until; at += 1)
      lowest = Math.min(lowest, timed[at]!.behindMs);
    return lowest;
  };
  const shifts: Shift[] = [];
  const placedAt: number[] = [];
  let offsetMs = timed.length ? Math.max(0, steady(0)) : 0;
  for (const [at, { index }] of timed.entries()) {
    const heldMs = at ? steady(at) - offsetMs : 0;
    // At the very end too little follows to tell late from held up, so it stays uncertainty.
    const settled = buffers.at(-1)![0] - buffers[at]![0] >= SETTLE_MS;
    if (heldMs >= (settled ? SHIFT_MS : JITTER_MS)) {
      shifts.push({ index, dueMs: index / 16 + offsetMs, ms: heldMs });
      offsetMs += heldMs;
    }
    placedAt.push(Math.round(index + offsetMs * 16));
  }
  const verdicts = judge(shifts, source);

  // Silence counts only up to the hang-up, or the end of the recording.
  const untilMs = Math.min(callEndMs, length / 16);
  const pauses: Pause[] = [];
  const segments: Segment[] = [];
  let shift = 0;
  let lastMs = 0;
  for (const [at, { index, size, behindMs }] of timed.entries()) {
    const start = placedAt[at]!;
    let segment = segments.at(-1);
    let pause: Pause | undefined;
    if (shifts[shift]?.index === index) {
      const { dueMs, ms } = shifts[shift]!;
      const counted = Math.min(dueMs + ms, untilMs) - dueMs;
      if (counted > 0) pause = { startMs: dueMs, ms: counted, samples: verdicts[shift]! };
      shift += 1;
    }
    if (pause) pauses.push(pause);
    // What came after the recording's end is not in it.
    if (start >= length) break;
    if (pause && segment && pause.ms < SEGMENT_GAP_MS) {
      segment.breaks += 1;
      segment.pausedMs += pause.ms;
      if (pause.samples !== "present") segment.missingMs += pause.ms;
    }
    if (!segment || (pause && pause.ms >= SEGMENT_GAP_MS)) {
      segment = {
        startMs: start / 16,
        endMs: 0,
        breaks: 0,
        pausedMs: 0,
        missingMs: 0,
        uncertaintyMs: 0,
      };
      segments.push(segment);
    }
    samples.set(source.subarray(index, index + Math.min(size, length - start)), start);
    segment.uncertaintyMs = Math.max(
      segment.uncertaintyMs,
      Math.abs((start - index) / 16 - behindMs),
    );
    lastMs = Math.min(start + size, length) / 16;
    segment.endMs = lastMs;
  }
  // Audio that stops for good before the call does is missing, unless a pause already says so.
  const endedMs = Math.max(lastMs, ...pauses.slice(-1).map(({ startMs, ms }) => startMs + ms));
  const early = segments.length ? untilMs - endedMs : 0;

  const missing = pauses.filter((each) => each.samples !== "present");
  const stoppedEarlyMs = early > JITTER_MS ? Math.round(early) : 0;
  const diagnostics = {
    peak: source.reduce((top, sample) => Math.max(top, Math.abs(sample)), 0),
    firstMs: segments.length ? Math.round(segments[0]!.startMs) : null,
    lastMs: Math.round(lastMs),
    pauses: pauses.length,
    lost: pauses.filter((each) => each.samples === "lost").length,
    unproven: pauses.filter((each) => each.samples === "unproven").length,
    pausedMs: Math.round(total(pauses)),
    missingMs: Math.round(total(missing)),
    longestGapMs: Math.round(most(pauses.map(({ ms }) => ms))),
    slowestMs: Math.round(slowest(pauses)),
    stoppedEarlyMs,
    largestErrorMs: Math.round(most(segments.map(({ uncertaintyMs }) => uncertaintyMs))),
    ...readTimes(buffers),
    // 1 is real time. A steady 0.5 is a slow audio clock; single low values are stalls.
    paceByTenSeconds: pace(buffers),
  };
  for (const segment of segments)
    for (const key of ["startMs", "endMs", "pausedMs", "missingMs", "uncertaintyMs"] as const)
      segment[key] = Math.round(segment[key]);
  for (const pause of pauses) {
    pause.startMs = Math.round(pause.startMs);
    pause.ms = Math.round(pause.ms);
  }
  return { samples, segments, pauses, diagnostics };
}

const total = (pauses: readonly Pause[]) => pauses.reduce((sum, { ms }) => sum + ms, 0);

/** The caller's pauses that the assistant's side had too: one track or the network is not to blame. */
function sharedPauses(caller: readonly Pause[], assistant: readonly Pause[]) {
  let next = 0;
  const shared = caller.filter(({ startMs, ms }) => {
    while (next < assistant.length) {
      const other = assistant[next]!;
      if (other.startMs + other.ms + SHARED_MS >= startMs)
        return other.startMs <= startMs + ms + SHARED_MS;
      next += 1;
    }
    return false;
  });
  return { pauses: shared.length, ms: total(shared) };
}

/** The most pause in any ten seconds. */
function slowest(pauses: readonly Pause[]) {
  let [worst, sum, from] = [0, 0, 0];
  for (const { startMs, ms } of pauses) {
    sum += ms;
    while (pauses[from]!.startMs < startMs - 10_000) sum -= pauses[from++]!.ms;
    worst = Math.max(worst, sum);
  }
  return worst;
}

/** The local caller recording repeats its marker this often, sample for sample. */
const NOISE_PERIOD = RATE;
const NOISE_WINDOW = RATE / 10;
/** Above the noise, which peaks at 33, and below any speech. */
const NOISE_PEAK = 60;
const NOISE_MATCH = 0.95;

/**
 * The caller's pauses, judged by the noise between the words. Played from a loop, it comes back
 * exactly one period later if nothing was lost in between, and early by what was lost if anything
 * was. That holds only while less than a period can be missing. Speech hides the noise, and so does
 * the end of a word, which is quiet too. So this looks on from each pause until two quiet moments
 * around it do compare, and they decide for every pause between them.
 */
function judgeByNoise(shifts: readonly Shift[], source: Int16Array): Verdict[] {
  const step = NOISE_WINDOW / 2;
  const isQuiet = remember((start) =>
    source.subarray(start, start + NOISE_WINDOW).every((sample) => Math.abs(sample) <= NOISE_PEAK),
  );
  /** How long the track was held up before each pause, and in all. */
  const heldMs = [0];
  for (const { ms } of shifts) heldMs.push(heldMs.at(-1)! + ms);
  /** How many pauses come before a sample. */
  const pausesBefore = (index: number) => {
    let [low, high] = [0, shifts.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (shifts[middle]!.index < index) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  /** What two windows so many periods apart say about the pauses between them. */
  const compared = Array.from({ length: 31 }, (_, periods) =>
    remember((after) => {
      const before = after - periods * NOISE_PERIOD;
      const held = heldMs[pausesBefore(after + NOISE_WINDOW)]! - heldMs[pausesBefore(before)]!;
      return held < 1_000 - SHIFT_MS ? lostBetween(source, before, after, held) : undefined;
    }),
  );

  return shifts.map(({ index }) => {
    const last = Math.min(source.length - NOISE_WINDOW, index + 30 * RATE);
    for (let after = Math.ceil(index / step) * step; after <= last; after += step) {
      if (!isQuiet(after)) continue;
      let periods = Math.ceil((after - index + NOISE_WINDOW) / NOISE_PERIOD);
      const before = () => after - periods * NOISE_PERIOD;
      while (periods < compared.length && before() >= 0 && !isQuiet(before())) periods += 1;
      if (periods >= compared.length || before() < 0) continue;
      const lostMs = compared[periods]!(after);
      if (lostMs === 0) return "present";
      // What matched must itself lie before the pause.
      if (lostMs !== undefined && before() + lostMs * 16 + NOISE_WINDOW <= index) return "lost";
    }
    return "unproven";
  });
}

/** How much is missing between two windows of the noise, or undefined if they do not compare. */
function lostBetween(source: Int16Array, before: number, after: number, heldMs: number) {
  // Tracks lose whole buffers, and no more than they were held up for.
  for (let lostMs = 0; lostMs <= heldMs + BUFFER_MS; lostMs += BUFFER_MS)
    if (alike(source, before + lostMs * 16, after) >= NOISE_MATCH) return lostMs;
  return undefined;
}

/** Keeps each answer, since many pauses ask about the same moments. */
function remember<T>(answer: (at: number) => T): (at: number) => T {
  const known = new Map<number, T>();
  return (at) => {
    if (!known.has(at)) known.set(at, answer(at));
    return known.get(at)!;
  };
}

/** The correlation of two windows: 1 for the same noise, near 0 for any other. */
function alike(source: Int16Array, one: number, other: number) {
  let [both, first, second] = [0, 0, 0];
  for (let at = 0; at < NOISE_WINDOW; at += 1) {
    const [a, b] = [source[one + at]!, source[other + at]!];
    both += a * b;
    first += a * a;
    second += b * b;
  }
  return first && second ? both / Math.sqrt(first * second) : 0;
}

/** Fewer readings than this, about a second of them, do not tell what a pause did. */
const READINGS = 10;
/**
 * WebRTC may count a buffer just before or just after the track dates it, so a reading that close to
 * one can be a whole buffer out. In sixteen recordings most such readings lay this near a buffer, in
 * runs long enough to outvote the others. The few that remain do not outvote them. Three
 * milliseconds gained nothing and left more pauses unproven.
 */
const EDGE_MS = 2;
/**
 * About three seconds of readings. A stall upsets the count for up to half a second, so most of
 * these are sound. With half as many, a few buffers taken out of those recordings went unnoticed.
 */
const SETTLED_READINGS = 32;
/**
 * The fewest clear readings with a middle to trust. With this many, no buffer taken out of those
 * recordings passed as present, at some 6,800 places. Asking for more only left more unproven.
 */
const CLEAR_READINGS = 5;

/**
 * The assistant's pauses, judged by WebRTC's own count of what it played. Where the track delivered
 * less than that, audio is missing from the recording. In a stall the count can run ahead for a
 * while, but a loss is never made up, so only a shortfall that lasts is one. Packets lost or thrown
 * away around a pause leave it unproven, for what they held was never played.
 */
function judgeByPlayout(
  shifts: readonly Shift[],
  buffers: readonly BufferTimes[],
  playout: readonly Playout[],
): Verdict[] {
  let delivered = 0;
  let next = 0;
  const readings = playout.map(([at, played, , , , packetsLost, packetsDiscarded]) => {
    for (; next < buffers.length && buffers[next]![0] <= at; next += 1)
      delivered += buffers[next]![1];
    const sinceMs = at - (buffers[next - 1]?.[0] ?? -Infinity);
    const untilMs = (buffers[next]?.[0] ?? Infinity) - at;
    const clear = Math.min(sinceMs, untilMs) >= EDGE_MS;
    return { shortMs: played - delivered / 16, delivered, clear, packetsLost, packetsDiscarded };
  });
  const clear = readings.filter((each) => each.clear);
  /** How much longer WebRTC played than was delivered, or undefined with too little to tell. */
  const short = (some: typeof readings) =>
    some.length < CLEAR_READINGS ? undefined : median(some.map(({ shortMs }) => shortMs));
  const lostMs = (before: typeof readings, after: typeof readings) => {
    const [was, is] = [short(before), short(after)];
    return was === undefined || is === undefined ? undefined : is - was;
  };
  const unchanged = (some: typeof readings, count: "packetsLost" | "packetsDiscarded") =>
    some.every((each) => each[count] !== null && each[count] === some[0]![count]);

  let split = 0;
  let clearSplit = 0;
  const verdicts = shifts.map(({ index }): Verdict => {
    while (split < readings.length && readings[split]!.delivered <= index) split += 1;
    while (clearSplit < clear.length && clear[clearSplit]!.delivered <= index) clearSplit += 1;
    if (split < READINGS || readings.length - split < READINGS) return "unproven";
    const lost = lostMs(
      clear.slice(Math.max(0, clearSplit - SETTLED_READINGS), clearSplit),
      clear.slice(clearSplit, clearSplit + SETTLED_READINGS),
    );
    if (lost === undefined) return "unproven";
    if (lost >= SHIFT_MS) return "lost";
    const around = readings.slice(split - READINGS, split + READINGS);
    return lost > -SHIFT_MS &&
      unchanged(around, "packetsLost") &&
      unchanged(around, "packetsDiscarded")
      ? "present"
      : "unproven";
  });
  // The whole call has the last word: if it is short and no pause is to blame, none is cleared.
  const inAll = lostMs(clear.slice(0, SETTLED_READINGS), clear.slice(-SETTLED_READINGS));
  return (inAll !== undefined && inAll < SHIFT_MS) || verdicts.includes("lost")
    ? verdicts
    : verdicts.map(() => "unproven");
}

const change = (now: number | null, was: number | null) =>
  now === null || was === null ? null : now - was;

/** WebRTC's totals, and when packets went missing. `playout` is on the page's clock. */
function playoutTotals(playout: readonly Playout[], startAt: number) {
  const last = playout.at(-1);
  if (!last) return null;
  const [playedMs, concealedMs, removedMs, insertedMs] = last
    .slice(1, 5)
    .map((ms) => Math.round(ms!));
  const [packetsLost, packetsDiscarded, packetsReceived] = last.slice(5);
  const packetChanges = playout.slice(1).flatMap(([at, , , , , nowLost, nowDiscarded], index) => {
    const [, , , , , wasLost, wasDiscarded] = playout[index]!;
    if (nowLost === wasLost && nowDiscarded === wasDiscarded) return [];
    return [
      {
        atMs: since(at, startAt),
        // Below zero when packets counted as lost came after all.
        lost: change(nowLost, wasLost),
        discarded: change(nowDiscarded, wasDiscarded),
      },
    ];
  });
  return {
    readings: playout.length,
    playedMs,
    concealedMs,
    removedMs,
    insertedMs,
    packetsLost,
    packetsDiscarded,
    packetsReceived,
    packetChanges,
  };
}

/**
 * The playout readings of a saved `capture-timing.json`, by name. Before the counts were kept apart
 * only their sum was saved, as `badPackets`. It stays that: what it was made of is not known.
 */
export function savedPlayout(timing: {
  playoutFields: readonly string[];
  playout: ReadonlyArray<ReadonlyArray<number | null>>;
}) {
  const names = [...PLAYOUT_FIELDS, "badPackets"] as const;
  return timing.playout.map(
    (reading) =>
      Object.fromEntries(
        names.map((name) => [name, reading[timing.playoutFields.indexOf(name)] ?? null]),
      ) as Record<(typeof names)[number], number | null>,
  );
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
      (each) =>
        Math.round((each.reduce((sum, [, size]) => sum + size, 0) / RATE / 10) * 1_000) / 1_000,
    );

/** Buffers by the ten seconds they were taken in, without the windows that have none. */
function windows(buffers: readonly BufferTimes[]): BufferTimes[][] {
  const first = buffers[0]?.[0] ?? 0;
  const groups: BufferTimes[][] = [];
  for (const times of buffers) (groups[Math.floor((times[0] - first) / 10_000)] ??= []).push(times);
  return groups.filter(Boolean);
}

function wavHeader(frames: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + frames * 4, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(frames * 4, 40);
  return header;
}

function stereoWav(left: Int16Array, right: Int16Array): Uint8Array {
  const wav = Buffer.alloc(44 + left.length * 4);
  wavHeader(left.length).copy(wav);
  for (let frame = 0; frame < left.length; frame += 1) {
    wav.writeInt16LE(left[frame]!, 44 + frame * 4);
    wav.writeInt16LE(right[frame]!, 46 + frame * 4);
  }
  return wav;
}

/** A later time than this is a broken clock, and would make a file of nothing but silence. */
const MAX_PARTIAL_MS = 3_600_000;

/**
 * The recording so far, on disk after every drain, for a run that is killed before it can save
 * `recording.wav`. It holds every sample in order. A side is moved to its own time only once it is
 * more than JITTER_MS behind, so this is coarser than `finish`, and nothing in it has been judged.
 * The file beside it has those moves and the approximate start, and no words, events or names.
 */
export function partialRecording(folder: string) {
  const wav = join(folder, "recording-partial.wav");
  const sidecar = join(folder, "recording-partial.json");
  // Never over an earlier run's.
  const file = openSync(wav, "wx+", 0o600);
  writeSync(file, wavHeader(0), 0, 44, 0);
  const ends: Record<SideName, number> = { caller: 0, assistant: 0 };
  const samples: Record<SideName, number> = { caller: 0, assistant: 0 };
  /** `[sample, frame]`: from this sample of a side on, where it lies in the file. */
  const moves: Record<SideName, Array<[sample: number, frame: number]>> = {
    caller: [],
    assistant: [],
  };
  let audioStartMs: number | undefined;
  let failed = false;

  const write = (drained: Drained) => {
    const [reading] = drained.clock;
    if (reading) audioStartMs ??= Math.round(reading[0] - reading[1] + drained.startAt);
    for (const [channel, name] of SIDES.entries()) {
      const pcm = Buffer.from(drained[name].pcm, "base64");
      const placed: Array<[at: number, from: number, size: number]> = [];
      let from = 0;
      for (const [taken, size] of drained[name].buffers) {
        const due = Math.round((taken - drained.startAt) * 16);
        if (due > MAX_PARTIAL_MS * 16) throw new Error("The buffers are not dated");
        if (due - ends[name] > JITTER_MS * 16) {
          ends[name] = due;
          moves[name].push([samples[name], due]);
        }
        placed.push([ends[name], from, size]);
        ends[name] += size;
        samples[name] += size;
        from += size;
      }
      if (!placed.length) continue;
      // The other side may already be there.
      const start = placed[0]![0];
      const frames = Buffer.alloc((ends[name] - start) * 4);
      readSync(file, frames, 0, frames.length, 44 + start * 4);
      for (const [at, first, size] of placed)
        for (let index = 0; index < size; index += 1)
          frames.writeInt16LE(
            pcm.readInt16LE((first + index) * 2),
            (at - start + index) * 4 + channel * 2,
          );
      writeSync(file, frames, 0, frames.length, 44 + start * 4);
    }
    const length = Math.max(ends.caller, ends.assistant);
    writeSync(file, wavHeader(length), 0, 44, 0);
    const text = JSON.stringify({
      partial: true,
      sampleRate: RATE,
      channels: SIDES,
      approximateAudioStartMs: audioStartMs ?? null,
      placedWithinMs: JITTER_MS,
      frames: ends,
      offsetFields: ["sample", "frame"],
      offsets: moves,
    });
    writeFileSync(`${sidecar}.new`, `${text}\n`, { mode: 0o600 });
    renameSync(`${sidecar}.new`, sidecar);
  };
  return {
    /** Losing this copy must not cost the call, so it only stops. */
    add(drained: Drained | null) {
      if (!drained || failed) return;
      try {
        write(drained);
      } catch {
        failed = true;
      }
    },
    get failed() {
      return failed;
    },
    /** Once the whole recording is saved. */
    remove() {
      closeSync(file);
      for (const path of [wav, sidecar]) rmSync(path, { force: true });
    },
  };
}
