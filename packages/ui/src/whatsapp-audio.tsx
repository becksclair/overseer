import type { PhoneInboxItem, WhatsAppAudio } from "@overseer/protocol";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { AudioClip } from "./voice-clips.ts";
import { useVoiceSample, VoiceSampleGlyph, VoiceWaveform } from "./voice-sample.tsx";

export type LoadWhatsAppClip = (item: PhoneInboxItem) => Promise<AudioClip>;

const SLICES = 320;
const DECODE_RATE = 8_000;
/** The last play request in any player, so a slow load cannot interrupt a newer one. */
let lastRequest = 0;
const SILENT: readonly number[] = Array.from({ length: SLICES }, () => 0);

/** Recordings already fetched for this inbox, so reopening it does not download them again. */
export class WhatsAppClips {
  readonly #fetch: (itemId: string) => Promise<Uint8Array<ArrayBuffer>>;
  readonly #clips = new Map<string, Promise<AudioClip>>();

  constructor(fetch: (itemId: string) => Promise<Uint8Array<ArrayBuffer>>) {
    this.#fetch = fetch;
  }

  readonly load: LoadWhatsAppClip = (item) => {
    const { itemId } = item;
    const saved = this.#clips.get(itemId);
    if (saved) return saved;
    const clip = this.#fetch(itemId).then((bytes) =>
      createClip(bytes, item.whatsappAudio?.seconds),
    );
    this.#clips.set(itemId, clip);
    clip.catch(() => {
      if (this.#clips.get(itemId) === clip) this.#clips.delete(itemId);
    });
    return clip;
  };

  /** Frees the recordings of every other item. */
  keep(itemIds: ReadonlySet<string>) {
    for (const [itemId, clip] of this.#clips) {
      if (itemIds.has(itemId)) continue;
      this.#clips.delete(itemId);
      clip.then(
        ({ source }) => URL.revokeObjectURL(source),
        () => {},
      );
    }
  }
}

async function createClip(bytes: Uint8Array<ArrayBuffer>, seconds = 0): Promise<AudioClip> {
  const source = URL.createObjectURL(new Blob([bytes]));
  try {
    // Decoding takes over its buffer, so it gets a copy.
    const decoded = await new OfflineAudioContext(1, 1, DECODE_RATE).decodeAudioData(
      bytes.slice().buffer,
    );
    return {
      source,
      seconds: decoded.duration,
      levels: loudnessLevels(decoded.getChannelData(0)),
    };
  } catch {
    // The player may still handle a file that cannot be drawn.
    return { source, seconds, levels: SILENT };
  }
}

/** Loudness (RMS) of 320 equal slices, scaled so the loudest is 255. */
export function loudnessLevels(samples: Float32Array): number[] {
  const slices = Array.from({ length: SLICES }, (_, index) => {
    const from = Math.floor((index * samples.length) / SLICES);
    const to = Math.floor(((index + 1) * samples.length) / SLICES);
    let sum = 0;
    for (let at = from; at < to; at += 1) sum += samples[at]! ** 2;
    return Math.sqrt(sum / Math.max(1, to - from));
  });
  const loudest = Math.max(...slices) || 1;
  return slices.map((level) => Math.round((255 * level) / loudest));
}

export function clockTime(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function WhatsAppAudioPlayer({
  item,
  audio,
  onLoad,
}: {
  item: PhoneInboxItem;
  audio: WhatsAppAudio;
  onLoad?: LoadWhatsAppClip;
}) {
  return (
    <div className="whatsapp-audio">
      {onLoad && <AudioPlayer item={item} audio={audio} onLoad={onLoad} />}
      <Transcript transcript={audio.transcript} />
    </div>
  );
}

export function AudioPlayer({
  item,
  audio,
  onLoad,
}: {
  item: PhoneInboxItem;
  audio: WhatsAppAudio;
  onLoad: LoadWhatsAppClip;
}) {
  const row = useRef<HTMLDivElement>(null);
  const [clip, setClip] = useState<AudioClip>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const { playing, failed, player } = useVoiceSample<AudioClip>(row);
  const active = playing !== undefined;
  const seconds = clip?.seconds || audio.seconds;

  // The waveform needs the recording, so it loads once the message is on screen.
  const draw = useEffectEvent(() => {
    onLoad(item).then(setClip, () => {});
  });
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      draw();
    });
    observer.observe(row.current!);
    return () => observer.disconnect();
  }, [item.itemId]);

  async function toggle() {
    const request = ++lastRequest;
    setError(undefined);
    if (clip) return player.toggle(clip);
    setLoading(true);
    try {
      const loaded = await onLoad(item);
      if (!row.current) return;
      setClip(loaded);
      if (request === lastRequest && !document.hidden) player.toggle(loaded);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t load the audio.");
    } finally {
      setLoading(false);
    }
  }

  const problem = failed ? "Couldn’t play. Tap to retry." : error;
  return (
    <>
      <div ref={row} className="ui-voice-row whatsapp-audio__player" data-playing={active}>
        <button
          type="button"
          className="ui-voice-play"
          data-playing={active}
          aria-label={`${active ? "Stop" : "Play"} audio from ${item.title}`}
          aria-busy={loading}
          disabled={loading}
          onClick={() => void toggle()}
        >
          <VoiceSampleGlyph playing={active} />
        </button>
        <span className="ui-voice-strip">
          <VoiceWaveform clip={clip ?? { source: "", seconds: 0, levels: SILENT }} />
          {seconds !== undefined && <small>{clockTime(seconds)}</small>}
        </span>
      </div>
      {problem && (
        <p className="whatsapp-audio__note" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}

function Transcript({ transcript }: { transcript: WhatsAppAudio["transcript"] }) {
  if (!transcript) return null;
  if (transcript.status === "complete")
    return (
      <p className="whatsapp-audio__transcript" dir="auto">
        {transcript.text}
      </p>
    );
  return (
    <p className="whatsapp-audio__note" role="status">
      {transcript.status === "pending" ? "Transcribing…" : `No transcript. ${transcript.reason}`}
    </p>
  );
}
