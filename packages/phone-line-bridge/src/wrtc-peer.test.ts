import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { int16ToPcm16LeBytes, pcm16LeBytesToInt16 } from "./resampler.ts";
import {
  applySoftLimitedOutputGain,
  createWrtcAudioPeerFactory,
  downmixToMonoInt16,
  WRTC_AUDIO_FRAME_BYTES,
  WRTC_AUDIO_FRAME_SAMPLES,
  WRTC_AUDIO_SAMPLE_RATE,
  type WrtcAudioData,
  type WrtcAudioSinkLike,
  type WrtcAudioSourceLike,
  type WrtcDataChannelLike,
  type WrtcMediaStreamTrackLike,
  type WrtcModuleLike,
  type WrtcPeerConnectionLike,
} from "./wrtc-peer.ts";

ownClock();

class FakeAudioTrack implements WrtcMediaStreamTrackLike {
  kind: string;
  stopped = false;
  constructor(kind = "audio") {
    this.kind = kind;
  }
  stop(): void {
    this.stopped = true;
  }
}

class FakeAudioSource implements WrtcAudioSourceLike {
  readonly pushed: WrtcAudioData[] = [];
  readonly track = new FakeAudioTrack("audio");
  createTrack(): WrtcMediaStreamTrackLike {
    return this.track;
  }
  onData(data: WrtcAudioData): void {
    this.pushed.push({
      ...data,
      samples: new Int16Array(data.samples),
    });
  }
}

class FakeAudioSink implements WrtcAudioSinkLike {
  ondata: ((data: WrtcAudioData) => void) | null = null;
  stopped = false;
  readonly track: WrtcMediaStreamTrackLike;
  constructor(track: WrtcMediaStreamTrackLike) {
    this.track = track;
  }
  stop(): void {
    this.stopped = true;
  }
  emit(data: WrtcAudioData): void {
    this.ondata?.(data);
  }
}

class FakeDataChannel implements WrtcDataChannelLike {
  readonly label: string;
  closed = false;
  constructor(label: string) {
    this.label = label;
  }
  close(): void {
    this.closed = true;
  }
}

class FakePeerConnection implements WrtcPeerConnectionLike {
  iceGatheringState = "new";
  localDescription: { type?: string; sdp?: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  onicecandidate: ((event: { candidate: unknown | null }) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  ontrack: ((event: { track: WrtcMediaStreamTrackLike }) => void) | null = null;
  readonly addedTracks: WrtcMediaStreamTrackLike[] = [];
  readonly dataChannels: FakeDataChannel[] = [];
  closed = false;
  autoCompleteIce = true;
  offerSdp =
    "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

  addTrack(track: WrtcMediaStreamTrackLike): unknown {
    this.addedTracks.push(track);
    return {};
  }

  createDataChannel(label: string): WrtcDataChannelLike {
    const dc = new FakeDataChannel(label);
    this.dataChannels.push(dc);
    return dc;
  }

  async createOffer(): Promise<{ type: string; sdp?: string }> {
    return { type: "offer", sdp: this.offerSdp };
  }

  async setLocalDescription(desc: { type: string; sdp?: string }): Promise<void> {
    this.localDescription = desc;
    if (this.autoCompleteIce) {
      queueMicrotask(() => {
        this.iceGatheringState = "complete";
        this.onicecandidate?.({ candidate: null });
      });
    }
  }

  async setRemoteDescription(desc: { type: string; sdp: string }): Promise<void> {
    this.remoteDescription = desc;
  }

  close(): void {
    this.closed = true;
  }
}

function createFakeWrtcHarness() {
  const pcs: FakePeerConnection[] = [];
  const sources: FakeAudioSource[] = [];
  const sinks: FakeAudioSink[] = [];

  const wrtc: WrtcModuleLike = {
    RTCPeerConnection: class extends FakePeerConnection {
      constructor() {
        super();
        pcs.push(this);
      }
    },
    MediaStream: class {
      readonly tracks: WrtcMediaStreamTrackLike[];
      constructor(tracks: WrtcMediaStreamTrackLike[] = []) {
        this.tracks = tracks;
      }
    },
    nonstandard: {
      RTCAudioSource: class extends FakeAudioSource {
        constructor() {
          super();
          sources.push(this);
        }
      },
      RTCAudioSink: class extends FakeAudioSink {
        constructor(track: WrtcMediaStreamTrackLike) {
          super(track);
          sinks.push(this);
        }
      },
    },
  };

  return { wrtc, pcs, sources, sinks };
}

describe("downmixToMonoInt16", () => {
  it("returns mono input unchanged", () => {
    const input = new Int16Array([100, -200, 32767, -32768]);
    expect(downmixToMonoInt16(input, 1)).toBe(input);
  });

  it("averages interleaved stereo channels into mono samples", () => {
    const stereo = new Int16Array([1000, 3000, -4000, 2000, 32767, 32767]);
    expect(Array.from(downmixToMonoInt16(stereo, 2))).toEqual([2000, -1000, 32767]);
  });
});

describe("applySoftLimitedOutputGain", () => {
  it("passes samples through unchanged at 0 dB", () => {
    const input = new Int16Array([0, 4096, -8192, 24000]);
    expect(applySoftLimitedOutputGain(input, 0)).toBe(input);
  });

  it("boosts quiet samples linearly and soft-limits peaks above knee at +5.5 dB", () => {
    const quiet = new Int16Array([2000, -2000]);
    const boostedQuiet = applySoftLimitedOutputGain(quiet, 5.5);
    const expectedLinear = Math.round(2000 * Math.pow(10, 5.5 / 20));
    expect(Math.abs((boostedQuiet[0] ?? 0) - expectedLinear)).toBeLessThanOrEqual(2);
    expect(boostedQuiet[1]).toBe(-(boostedQuiet[0] ?? 0));

    const loud = new Int16Array([26_000, -26_000, 32_767, -32_768]);
    const limited = applySoftLimitedOutputGain(loud, 5.5);
    expect(limited[0]).toBeGreaterThan(28_000);
    expect(limited[0]).toBeLessThanOrEqual(32_767);
    expect(limited[1]).toBeLessThan(-28_000);
    expect(limited[1]).toBeGreaterThanOrEqual(-32_768);
    expect(limited[2]).toBeLessThanOrEqual(32_767);
    expect(limited[3]).toBeGreaterThanOrEqual(-32_768);
  });
});

describe("createWrtcAudioPeerFactory", () => {
  it("rejects native @roamhq/wrtc under Bun with clear Node runtime guidance", () => {
    const factory = createWrtcAudioPeerFactory();
    expect(() =>
      factory.createPeer({
        sessionId: "phone-line-bun-guard",
        callId: "call-1",
        callerNumber: "+34611222333",
        callDirection: "inbound",
      }),
    ).toThrow(/must run under Node/);
  });

  it("creates an offer with local audio track and oai-events DataChannel, applies answer, and bridges audio in both directions", async () => {
    const harness = createFakeWrtcHarness();
    const factory = createWrtcAudioPeerFactory({ wrtc: harness.wrtc });
    const peer = await factory.createPeer({
      sessionId: "phone-line-1",
      callId: "call-1",
      callerNumber: "+34611222333",
      callDirection: "inbound",
    });

    expect(peer.sampleRate).toBe(WRTC_AUDIO_SAMPLE_RATE);
    const pc = harness.pcs[0]!;
    const source = harness.sources[0]!;
    expect(pc.addedTracks).toHaveLength(1);
    expect(pc.dataChannels.map((dc) => dc.label)).toEqual(["oai-events"]);

    const offer = await peer.createOffer();
    expect(offer).toContain("v=0");
    await peer.applyAnswer("v=0\r\ns=answer\r\n");
    expect(pc.remoteDescription).toEqual({ type: "answer", sdp: "v=0\r\ns=answer\r\n" });

    // Caller audio: one 20 ms Vocalis frame (1920 bytes) splits into exactly two 10 ms (480-sample) RTCAudioSource chunks.
    const vocalisFrame = new Int16Array(WRTC_AUDIO_FRAME_SAMPLES * 2);
    for (let i = 0; i < vocalisFrame.length; i += 1) {
      vocalisFrame[i] = (i % 100) * 100;
    }
    peer.pushCallerAudio(int16ToPcm16LeBytes(vocalisFrame));
    expect(source.pushed).toHaveLength(2);
    expect(source.pushed[0]?.sampleRate).toBe(48_000);
    expect(source.pushed[0]?.channelCount).toBe(1);
    expect(source.pushed[0]?.numberOfFrames).toBe(480);
    expect(source.pushed[0]?.samples.length).toBe(480);
    expect(source.pushed[1]?.samples.length).toBe(480);

    // Remote audio: apply +5.5 dB output gain, verify stereo downmix + 24 kHz -> 48 kHz resampling + listener isolation.
    peer.setOutputGainDb?.(5.5);
    const received: Uint8Array[] = [];
    peer.onModelAudio(() => {
      throw new Error("downstream boom");
    });
    const unsub = peer.onModelAudio((bytes) => received.push(bytes));

    // Non-audio tracks are ignored.
    pc.ontrack?.({ track: new FakeAudioTrack("video") });
    expect(harness.sinks).toHaveLength(0);

    // Remote audio track attaches RTCAudioSink.
    pc.ontrack?.({ track: new FakeAudioTrack("audio") });
    expect(harness.sinks).toHaveLength(1);
    const sink = harness.sinks[0]!;

    // 48 kHz mono frame boosted by +5.5 dB.
    const mono48k = new Int16Array(480).fill(2000);
    sink.emit({ samples: mono48k, sampleRate: 48_000, channelCount: 1 });
    expect(received).toHaveLength(1);
    expect(received[0]!.byteLength).toBe(WRTC_AUDIO_FRAME_BYTES);
    const decoded = pcm16LeBytesToInt16(received[0]!);
    const expectedBoosted = Math.round(2000 * Math.pow(10, 5.5 / 20));
    expect(Math.abs((decoded[0] ?? 0) - expectedBoosted)).toBeLessThanOrEqual(2);

    // 24 kHz stereo frame downmixed and resampled to 48 kHz.
    const stereo24k = new Int16Array(240 * 2).fill(1500);
    sink.emit({ samples: stereo24k, sampleRate: 24_000, channelCount: 2 });
    expect(received).toHaveLength(2);
    expect(received[1]!.byteLength).toBeGreaterThan(0);

    unsub();
    sink.emit({ samples: mono48k, sampleRate: 48_000, channelCount: 1 });
    expect(received).toHaveLength(2);

    // Idempotent teardown cleans up sink, DataChannel, local track, and PeerConnection.
    await peer.close();
    await peer.close();
    expect(sink.stopped).toBe(true);
    expect(pc.dataChannels[0]!.closed).toBe(true);
    expect(source.track.stopped).toBe(true);
    expect(pc.closed).toBe(true);
  });

  it("unblocks an in-flight createOffer immediately when close() is called during ICE gathering", async () => {
    const harness = createFakeWrtcHarness();
    const factory = createWrtcAudioPeerFactory({
      wrtc: harness.wrtc,
      iceGatheringTimeoutMs: 5_000,
    });
    const peer = await factory.createPeer({
      sessionId: "phone-line-abort",
      callId: "call-abort",
      callerNumber: null,
      callDirection: "inbound",
    });
    harness.pcs[0]!.autoCompleteIce = false;

    const startedAt = Date.now();
    const offerPromise = peer.createOffer();
    setTimeout(() => {
      void peer.close();
    }, 20);

    await expect(offerPromise).rejects.toThrow(/closed while gathering ICE/);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("aborts immediately when close() runs while setLocalDescription is awaiting", async () => {
    const harness = createFakeWrtcHarness();
    const factory = createWrtcAudioPeerFactory({
      wrtc: harness.wrtc,
      iceGatheringTimeoutMs: 5_000,
    });
    const peer = await factory.createPeer({
      sessionId: "phone-line-abort-sld",
      callId: "call-abort-sld",
      callerNumber: null,
      callDirection: "inbound",
    });
    const pc = harness.pcs[0]!;
    pc.autoCompleteIce = false;
    pc.setLocalDescription = async (desc) => {
      await new Promise((done) => setTimeout(done, 20));
      pc.localDescription = desc;
    };

    const startedAt = Date.now();
    const offerPromise = peer.createOffer();
    setTimeout(() => {
      void peer.close();
    }, 5);

    await expect(offerPromise).rejects.toThrow(/closed while setting local description/);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("bridges real 48 kHz Opus audio between two @roamhq/wrtc peers under Node", () => {
    const nodeBin = Bun.which("node");
    if (!nodeBin) return;

    const pkgRoot = resolve(import.meta.dir, "..");
    const script = `
      const wrtc = require("@roamhq/wrtc");
      const { RTCPeerConnection, MediaStream, nonstandard: { RTCAudioSource, RTCAudioSink } } = wrtc;

      async function runCall() {
        const pc1 = new RTCPeerConnection();
        const pc2 = new RTCPeerConnection();
        const src = new RTCAudioSource();
        const track = src.createTrack();
        pc1.addTrack(track, new MediaStream([track]));
        const dc = pc1.createDataChannel("oai-events");

        let rxFrames = 0;
        let maxAbs = 0;
        let sink = null;
        pc2.ontrack = (ev) => {
          sink = new RTCAudioSink(ev.track);
          sink.ondata = (data) => {
            rxFrames += 1;
            for (let i = 0; i < data.samples.length; i += 1) {
              const v = Math.abs(data.samples[i]);
              if (v > maxAbs) maxAbs = v;
            }
          };
        };

        pc1.onicecandidate = (e) => { if (e.candidate) pc2.addIceCandidate(e.candidate).catch(() => {}); };
        pc2.onicecandidate = (e) => { if (e.candidate) pc1.addIceCandidate(e.candidate).catch(() => {}); };

        const waitConnected = (pc, label) =>
          new Promise((resolve, reject) => {
            const isReady = () =>
              pc.connectionState === "connected" ||
              pc.iceConnectionState === "connected" ||
              pc.iceConnectionState === "completed";
            if (isReady()) return resolve();
            const timer = setTimeout(
              () =>
                reject(
                  new Error(
                    label +
                      " connect timeout (conn=" +
                      pc.connectionState +
                      ", ice=" +
                      pc.iceConnectionState +
                      ")",
                  ),
                ),
              10_000,
            );
            const check = () => {
              if (isReady()) {
                clearTimeout(timer);
                resolve();
              }
            };
            pc.onconnectionstatechange = check;
            pc.oniceconnectionstatechange = check;
          });

        const offer = await pc1.createOffer();
        await pc1.setLocalDescription(offer);
        await pc2.setRemoteDescription(offer);
        const answer = await pc2.createAnswer();
        await pc2.setLocalDescription(answer);
        await pc1.setRemoteDescription(answer);

        await Promise.all([waitConnected(pc1, "pc1"), waitConnected(pc2, "pc2")]);

        const tone = new Int16Array(480);
        for (let i = 0; i < 480; i += 1) {
          tone[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 14000);
        }
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline && (rxFrames < 10 || maxAbs < 500)) {
          src.onData({ samples: new Int16Array(tone), sampleRate: 48000, bitsPerSample: 16, channelCount: 1, numberOfFrames: 480 });
          await new Promise((r) => setTimeout(r, 10));
        }

        if (sink) {
          sink.ondata = null;
          sink.stop();
        }
        dc.close();
        track.stop();
        pc1.close();
        pc2.close();
        if (rxFrames < 10 || maxAbs < 500) {
          console.error(
            JSON.stringify({
              rxFrames,
              maxAbs,
              pc1: pc1.connectionState,
              pc2: pc2.connectionState,
            }),
          );
          process.exit(2);
        }
        return { rxFrames, maxAbs };
      }

      async function main() {
        // Run two back-to-back calls to prove clean peer reuse in one long-lived Node process.
        const first = await runCall();
        const second = await runCall();
        console.log(JSON.stringify({ ok: true, rxFrames: first.rxFrames + second.rxFrames, maxAbs: Math.min(first.maxAbs, second.maxAbs) }));
        // Explicit exit matches the bridge CLI and avoids @roamhq/wrtc's Linux V8 env-teardown finalizer crash.
        process.exit(0);
      }
      main().catch((err) => { console.error(err); process.exit(1); });
    `;

    const result = spawnSync(nodeBin, ["-e", script], {
      cwd: pkgRoot,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect({
      status: result.status,
      stderr: result.stderr,
    }).toEqual({
      status: 0,
      stderr: "",
    });
    const parsed = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      rxFrames: number;
      maxAbs: number;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.rxFrames).toBeGreaterThanOrEqual(20);
    expect(parsed.maxAbs).toBeGreaterThanOrEqual(500);
  });
});
