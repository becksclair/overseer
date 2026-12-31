import {
  loudnessLevels,
  WAVEFORM_SLICES,
  type PhoneInboxItem,
  type VoiceLocale,
  type WhatsAppAudio,
} from "@overseer/protocol";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { cardTexts } from "./card-texts.ts";
import type { AudioClip } from "./voice-clips.ts";
import { useVoiceSample, VoiceSampleGlyph, VoiceWaveform } from "./voice-sample.tsx";

export type LoadWhatsAppClip = (item: PhoneInboxItem) => Promise<AudioClip>;

const DECODE_RATE = 8_000;
/** The last play request in any player, so a slow load cannot interrupt a newer one. */
let lastRequest = 0;
const SILENT: readonly number[] = Array.from({ length: WAVEFORM_SLICES }, () => 0);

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

export async function createClip(
  bytes: Uint8Array<ArrayBuffer>,
  seconds = 0,
  file = new Blob([bytes]),
): Promise<AudioClip> {
  const source = URL.createObjectURL(file);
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

export function clockTime(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function WhatsAppAudioPlayer({
  language = "en",
  item,
  audio,
  onLoad,
}: {
  language?: VoiceLocale | undefined;
  item: PhoneInboxItem;
  audio: WhatsAppAudio;
  onLoad?: LoadWhatsAppClip;
}) {
  return (
    <div className="whatsapp-audio">
      {onLoad && (
        <AudioPlayer
          key={item.itemId}
          language={language}
          label={`${cardTexts(language).voiceNote.from} ${item.title}`}
          seconds={audio.seconds}
          onLoad={() => onLoad(item)}
        />
      )}
      <Transcript language={language} transcript={audio.transcript} />
    </div>
  );
}

export function AudioPlayer({
  label,
  pausable,
  seconds: expected,
  onLoad,
  language,
}: {
  label: string;
  pausable?: boolean;
  seconds?: number;
  /** Called again for each attempt, so it should keep what it has loaded. */
  onLoad: () => Promise<AudioClip>;
  language?: VoiceLocale;
}) {
  const texts = cardTexts(language);
  const row = useRef<HTMLDivElement>(null);
  const [clip, setClip] = useState<AudioClip>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const { playing, paused, failed, player } = useVoiceSample<AudioClip>(row);
  const active = playing !== undefined;
  const seconds = clip?.seconds || expected;

  // The waveform needs the recording, so it loads once the message is on screen.
  const draw = useEffectEvent(() => {
    onLoad().then(setClip, () => {});
  });
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      draw();
    });
    observer.observe(row.current!);
    return () => observer.disconnect();
  }, []);

  async function toggle() {
    const request = ++lastRequest;
    setError(undefined);
    if (clip) return player.toggle(clip, pausable);
    setLoading(true);
    try {
      const loaded = await onLoad();
      if (!row.current) return;
      setClip(loaded);
      if (request === lastRequest && !document.hidden) player.toggle(loaded, pausable);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : texts.noAudio);
    } finally {
      setLoading(false);
    }
  }

  const problem = failed ? texts.audioStopped : error;
  return (
    <>
      <div
        ref={row}
        className="ui-voice-row whatsapp-audio__player"
        data-playing={active || !!paused}
      >
        <button
          type="button"
          className="ui-voice-play"
          data-playing={active}
          aria-label={(active ? (pausable ? texts.pause : texts.stop) : texts.play)(label)}
          aria-busy={loading}
          disabled={loading}
          onClick={() => void toggle()}
        >
          <VoiceSampleGlyph playing={active} pausable={pausable} />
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

function Transcript({
  transcript,
  language,
}: {
  transcript: WhatsAppAudio["transcript"];
  language: VoiceLocale;
}) {
  const words = cardTexts(language).voiceNote;
  if (!transcript) return null;
  if (transcript.status === "complete")
    return (
      <p className="whatsapp-audio__transcript" dir="auto">
        {transcript.text}
      </p>
    );
  return (
    <p className="whatsapp-audio__note" role="status">
      {transcript.status === "pending"
        ? words.transcribing
        : `${words.missing} ${transcript.reason}`}
    </p>
  );
}
