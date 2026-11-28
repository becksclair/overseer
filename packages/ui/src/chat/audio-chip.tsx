import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Pause, Play, TriangleAlert } from "lucide-react";

let activeAudioElement: HTMLAudioElement | null = null;

export function middleTruncateAttachmentName(name: string, maxCharacters = 36): string {
  const characters = Array.from(name);
  if (characters.length <= maxCharacters) return name;
  if (maxCharacters <= 0) return "";
  if (maxCharacters === 1) return "…";
  const available = maxCharacters - 1;
  const suffixLength = Math.min(available - 1, available >= 18 ? 14 : Math.ceil(available / 2));
  const prefixLength = available - suffixLength;
  const suffix = suffixLength === 0 ? "" : characters.slice(-suffixLength).join("");
  return `${characters.slice(0, prefixLength).join("")}…${suffix}`;
}

export function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function AudioChip({
  src,
  name,
  failed = false,
  onRetry,
  onError,
}: {
  src?: string;
  name: string;
  failed?: boolean;
  onRetry?: () => void;
  onError?: () => void;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [duration, setDuration] = useState(0);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    setPlaying(false);
    setReady(false);
    setDuration(0);
    setElapsed(0);
    const element = audioRef.current;
    if (!element) return;
    if (element.readyState >= 1) {
      setReady(true);
      if (Number.isFinite(element.duration)) setDuration(element.duration);
    }
    return () => {
      element.pause();
      if (activeAudioElement === element) activeAudioElement = null;
    };
  }, [src, failed]);

  const loading = !failed && !ready;
  const progress = duration > 0 ? Math.min(100, Math.max(0, (elapsed / duration) * 100)) : 0;
  const displayName = middleTruncateAttachmentName(name);
  const timeLabel = failed
    ? "Unavailable"
    : loading
      ? "..."
      : duration > 0
        ? elapsed > 0 || playing
          ? `${formatAudioTime(elapsed)} / ${formatAudioTime(duration)}`
          : formatAudioTime(duration)
        : formatAudioTime(elapsed);

  const actionLabel = failed
    ? `Audio unavailable. Retry ${name}`
    : loading
      ? `Loading ${name}`
      : playing
        ? `Pause ${name}`
        : `Play ${name}`;

  const Icon = failed ? TriangleAlert : loading ? LoaderCircle : playing ? Pause : Play;

  function togglePlayback() {
    if (failed) {
      onRetry?.();
      return;
    }
    const element = audioRef.current;
    if (!element) return;
    if (!element.paused) {
      element.pause();
      return;
    }
    if (activeAudioElement && activeAudioElement !== element) {
      activeAudioElement.pause();
    }
    activeAudioElement = element;
    void element.play().catch((error: unknown) => {
      if (activeAudioElement === element) activeAudioElement = null;
      if (!(error instanceof DOMException && error.name === "AbortError")) onError?.();
    });
  }

  return (
    <span className="chat-audio-host">
      <button
        type="button"
        className="chat-audio-chip"
        data-state={failed ? "failed" : loading ? "loading" : playing ? "playing" : "ready"}
        aria-label={actionLabel}
        disabled={!failed && !src}
        title={failed ? "Audio unavailable. Click to retry playback." : name}
        onClick={togglePlayback}
      >
        <span
          className="chat-audio-progress"
          aria-hidden="true"
          style={{ width: `${progress}%` }}
        />
        <span className="chat-audio-icon" aria-hidden="true">
          <Icon className={loading && src ? "chat-audio-spinner" : undefined} />
        </span>
        <span className="chat-audio-name">{displayName}</span>
        <span className="chat-audio-time" dir="ltr">
          {timeLabel}
        </span>
      </button>
      {src && !failed ? (
        <audio
          ref={audioRef}
          hidden
          preload="metadata"
          src={src}
          aria-label={name}
          onLoadedMetadata={(event) => {
            setReady(true);
            const value = event.currentTarget.duration;
            setDuration(Number.isFinite(value) ? value : 0);
          }}
          onLoadedData={() => setReady(true)}
          onCanPlay={() => setReady(true)}
          onDurationChange={(event) => {
            const value = event.currentTarget.duration;
            setDuration(Number.isFinite(value) ? value : 0);
          }}
          onTimeUpdate={(event) => setElapsed(event.currentTarget.currentTime)}
          onPlay={(event) => {
            if (activeAudioElement && activeAudioElement !== event.currentTarget) {
              event.currentTarget.pause();
              return;
            }
            activeAudioElement = event.currentTarget;
            setPlaying(true);
          }}
          onPause={(event) => {
            if (activeAudioElement === event.currentTarget) activeAudioElement = null;
            setPlaying(false);
          }}
          onEnded={(event) => {
            if (activeAudioElement === event.currentTarget) activeAudioElement = null;
            setPlaying(false);
            setElapsed(0);
          }}
          onError={() => {
            setPlaying(false);
            setReady(false);
            onError?.();
          }}
        />
      ) : null}
    </span>
  );
}
