import { OPENAI_OUT_OF_CREDITS } from "@overseer/protocol";
import { Pause, Play, Square } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { fallSilent, isSounding, takeOver, type Sound } from "./sounding.ts";
import { voiceClipUrl, type AudioClip, type VoiceClip } from "./voice-clips.ts";

export type VoiceSampleState<Clip extends AudioClip = VoiceClip> = {
  playing?: Clip;
  paused?: Clip;
  failed?: Clip;
  loading?: string;
  loadFailed?: string;
  /** Why loading failed, if trying again cannot help. */
  problem?: string;
};
type VoiceSampleView<Clip extends AudioClip> = {
  state(next: VoiceSampleState<Clip>): void;
  /** How much of the recording has played, from 0 to 1. */
  progress(played: number): void;
};

/** Plays one picker's samples. Starting any sample stops whichever other one was playing. */
export class VoiceSamplePlayer<Clip extends AudioClip = VoiceClip> {
  #view: VoiceSampleView<Clip>;
  #audio: HTMLAudioElement | undefined;
  #clip: Clip | undefined;
  #loading: string | undefined;
  #sound: Sound | undefined;

  constructor(view: VoiceSampleView<Clip>) {
    this.#view = view;
  }

  #begin(): Sound {
    const sound = { stop: () => this.stop() };
    takeOver(sound);
    this.#sound = sound;
    return sound;
  }

  async load(id: string, sample: () => Promise<Clip>) {
    if (this.#loading === id) return this.stop();
    const pending = this.#begin();
    this.#loading = id;
    this.#view.progress(0);
    this.#view.state({ loading: id });
    try {
      const clip = await sample();
      if (!isSounding(pending)) return;
      if (document.hidden) return this.stop();
      this.toggle(clip);
    } catch (error) {
      if (!isSounding(pending)) return;
      this.stop();
      const outOfCredits = error instanceof Error && error.message === OPENAI_OUT_OF_CREDITS;
      this.#view.state({ loadFailed: id, ...(outOfCredits && { problem: error.message }) });
    }
  }

  toggle(clip: Clip, pausable = false) {
    if (this.#clip === clip) {
      if (!pausable || !this.#audio) return this.stop();
      const audio = this.#audio;
      if (!audio.paused) {
        audio.pause();
        this.#view.state({ paused: clip });
      } else {
        this.#view.state({ playing: clip });
        void audio.play().catch(() => {
          if (this.#audio !== audio) return;
          this.stop();
          this.#view.state({ failed: clip });
        });
      }
      return;
    }
    this.#begin();
    const audio = new Audio(voiceClipUrl(clip));
    this.#audio = audio;
    this.#clip = clip;
    this.#view.progress(0);
    this.#view.state({ playing: clip });

    const current = () => this.#audio === audio;
    const fail = () => {
      if (!current()) return;
      this.stop();
      this.#view.state({ failed: clip });
    };
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const advance = () => {
      if (!current()) return;
      const seconds = Number.isFinite(audio.duration) ? audio.duration : clip.seconds;
      this.#view.progress(Math.min(1, audio.currentTime / seconds));
      if (smooth && !audio.paused) requestAnimationFrame(advance);
    };
    audio.addEventListener("playing", advance);
    if (!smooth) audio.addEventListener("timeupdate", advance);
    audio.addEventListener("ended", () => {
      if (current()) this.stop();
    });
    audio.addEventListener("error", fail);
    audio.play().catch(fail);
  }

  stop() {
    if (!this.#audio && !this.#loading) return;
    const audio = this.#audio;
    this.#audio = undefined;
    this.#clip = undefined;
    this.#loading = undefined;
    if (this.#sound) fallSilent(this.#sound);
    audio?.pause();
    this.#view.state({});
  }
}

/** One picker's sample. Progress goes to `--played` on `track`, so a frame never re-renders. */
export function useVoiceSample<Clip extends AudioClip = VoiceClip>(
  track: RefObject<HTMLElement | null>,
) {
  const [state, setState] = useState<VoiceSampleState<Clip>>({});
  const [player] = useState(
    () =>
      new VoiceSamplePlayer<Clip>({
        state: setState,
        progress: (played) => track.current?.style.setProperty("--played", `${100 * played}%`),
      }),
  );

  useLayoutEffect(() => () => player.stop(), [player]);
  useEffect(() => {
    if (!state.playing && !state.loading) return;
    const stop = () => player.stop();
    const stopInBackground = () => {
      if (document.hidden) player.stop();
    };
    document.addEventListener("visibilitychange", stopInBackground);
    window.addEventListener("pagehide", stop);
    return () => {
      document.removeEventListener("visibilitychange", stopInBackground);
      window.removeEventListener("pagehide", stop);
    };
  }, [player, state.playing, state.loading]);

  return { ...state, player };
}

export function VoiceSampleGlyph({ playing, pausable }: { playing: boolean; pausable?: boolean }) {
  const Icon = playing ? (pausable ? Pause : Square) : Play;
  return (
    <span className="ui-voice-play-face" aria-hidden="true">
      <Icon fill="currentColor" />
    </span>
  );
}

/** The recording's own waveform. The copy on top is clipped to `--played` while it plays. */
export function VoiceWaveform({ clip }: { clip: AudioClip }) {
  const host = useRef<HTMLSpanElement>(null);
  const [count, setCount] = useState(42);

  useLayoutEffect(() => {
    const element = host.current!;
    const fit = (width: number) => setCount(waveformBarCount(clip, width));
    fit(element.clientWidth);
    const observer = new ResizeObserver(([entry]) => fit(entry!.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, [clip]);

  const path = useMemo(() => waveformPath(clip.levels, count), [clip, count]);
  return (
    <span className="ui-voice-bars" ref={host}>
      {["all", "played"].map((layer) => (
        <svg
          key={layer}
          data-layer={layer}
          viewBox={`0 0 ${count * 4} 18`}
          preserveAspectRatio="none"
          focusable="false"
        >
          <path d={path} />
        </svg>
      ))}
    </span>
  );
}

function waveformBarCount(clip: AudioClip, width: number): number {
  return Math.min(clip.levels.length, Math.max(1, Math.round(width / 4)));
}

/** Vertical strokes 4 units apart, centered in an 18-unit band and scaled to the loudest. */
export function waveformPath(levels: readonly number[], count: number): string {
  const ratio = levels.length / count;
  const bars = Array.from({ length: count }, (_, index) => {
    const part = levels.slice(Math.floor(index * ratio), Math.floor((index + 1) * ratio));
    return Math.sqrt(part.reduce((sum, level) => sum + level * level, 0) / part.length);
  });
  const loudest = Math.max(1, ...bars);
  return bars
    .map((bar, index) => {
      const reach = Math.max(0.2, Math.round(77 * (bar / loudest) ** 0.56) / 10);
      return `M${4 * index + 2} ${(9 - reach).toFixed(1)}v${(2 * reach).toFixed(1)}`;
    })
    .join("");
}
