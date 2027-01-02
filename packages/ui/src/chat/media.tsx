import { resolveVoiceLocale } from "@overseer/protocol";
import { cardTexts } from "../card-texts.ts";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Download, Expand, File, RefreshCw, X } from "lucide-react";
import { useDark } from "../halo-shell.tsx";
import { AudioChip } from "./audio-chip.tsx";
import { useMediaActions } from "./media-actions.tsx";
import type { ChatAsset, ChatTimelineOptions, OpenMedia } from "./model.ts";

function Viewer({
  title,
  close,
  actions,
  children,
  onKey,
}: {
  title: string;
  actions?: ReactNode;
  close: () => void;
  children: ReactNode;
  onKey?: (key: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // It closes while it is still on the page. Only then does the focus go back to what opened it.
  useLayoutEffect(() => {
    const modal = ref.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      className="chat-viewer"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        // Portal events still bubble through the Markdown link that owns this preview.
        event.stopPropagation();
        if (event.target === ref.current) close();
      }}
      onAuxClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => onKey?.(event.key)}
    >
      <header>
        <span>{title}</span>
        <span className="chat-viewer-actions">
          {actions}
          <button type="button" aria-label="Close preview" onClick={close}>
            <X />
          </button>
        </span>
      </header>
      {children}
    </dialog>,
    document.body,
  );
}

export function PreviewableImage({
  url,
  title,
  mime,
  options,
  onError,
}: Omit<OpenMedia, "kind"> & { options: ChatTimelineOptions; onError?: () => void }) {
  const [gallery, setGallery] = useState<OpenMedia[]>([]);
  const [index, setIndex] = useState(0);
  const selected = gallery[index];
  const { buttons, note } = useMediaActions(selected, options);
  function step(delta: number) {
    setIndex((i) => (i + delta + gallery.length) % gallery.length);
  }
  return (
    <>
      <button
        type="button"
        className="chat-image-button"
        aria-label={`Expand ${title}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const button = event.currentTarget;
          const images = [
            ...(button
              .closest("article")
              ?.querySelectorAll<HTMLImageElement>(".chat-image-button img") ?? []),
          ];
          const position = images.indexOf(button.querySelector("img")!);
          setGallery(
            position < 0
              ? [{ kind: "image", url, title, mime }]
              : images.map((img) => ({
                  kind: "image",
                  url: img.src,
                  title: img.alt,
                  mime: img.dataset.mime,
                })),
          );
          setIndex(Math.max(0, position));
        }}
      >
        <img src={url} alt={title} data-mime={mime} onError={onError} />
      </button>
      {/* It can still fail after the reader closed the picture. */}
      {!selected && note}
      {selected && (
        <Viewer
          title={selected.title}
          actions={buttons}
          close={() => setGallery([])}
          onKey={(key) => {
            if (key === "ArrowRight") step(1);
            if (key === "ArrowLeft") step(-1);
          }}
        >
          <img
            className="chat-viewer-image"
            src={
              /\/picture-[0-9a-f-]{36}-\d+$/.test(selected.url)
                ? selected.url + "?original=1"
                : selected.url
            }
            alt={selected.title}
          />
          {note}
          {gallery.length > 1 && (
            <footer>
              <button type="button" aria-label="Previous image" onClick={() => step(-1)}>
                <ChevronLeft />
              </button>
              <span>
                {index + 1} / {gallery.length}
              </span>
              <button type="button" aria-label="Next image" onClick={() => step(1)}>
                <ChevronRight />
              </button>
            </footer>
          )}
        </Viewer>
      )}
    </>
  );
}

function Video({
  url,
  title,
  mime,
  options,
  onError,
}: Omit<OpenMedia, "kind"> & { options: ChatTimelineOptions; onError: () => void }) {
  const { buttons, note } = useMediaActions({ kind: "video", url, title, mime }, options);
  return (
    <span className="chat-player">
      <span className="chat-media-title">
        <span>{title}</span>
        {buttons}
      </span>
      <video
        src={url}
        controls
        playsInline
        preload="metadata"
        aria-label={title}
        onError={onError}
      />
      {note}
    </span>
  );
}

function HtmlCard({ url, asset }: { url: string; asset: ChatAsset }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  // A frame only sees the system preference. The fragment carries the saved choice without a reload.
  const appearance = useDark() ? "dark" : "light";
  function toggle() {
    const card = dialog.current!;
    // Promote the existing frame into the top layer so its interactive state survives.
    card.close();
    if (expanded) card.show();
    else card.showModal();
    setExpanded(!expanded);
  }
  return (
    <dialog
      ref={dialog}
      open
      className="chat-asset-card"
      role={expanded ? "dialog" : "group"}
      aria-label={asset.title}
      onCancel={(event) => {
        event.preventDefault();
        toggle();
      }}
    >
      <span className="chat-block-toolbar">
        <span>{asset.title}</span>
        <button
          type="button"
          aria-label={expanded ? "Close preview" : `Expand ${asset.title}`}
          onClick={toggle}
        >
          {expanded ? <X /> : <Expand />}
        </button>
      </span>
      <iframe
        className={expanded ? "chat-viewer-frame" : "chat-artifact-frame"}
        src={`${url}#appearance=${appearance}`}
        title={asset.title}
        height={Math.max(110, Math.min(900, asset.height ?? 300))}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
      />
    </dialog>
  );
}

export function Media({
  source,
  asset,
  title,
  kind,
  options,
  sessionId,
}: {
  source?: string;
  asset?: ChatAsset;
  title: string;
  kind: ChatAsset["kind"];
  options: ChatTimelineOptions;
  /** The leg that has the file. */
  sessionId?: string;
}) {
  const target = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [resource, setResource] = useState<string>();
  const download = kind === "file" && asset ? options.downloadAsset : undefined;
  useEffect(() => {
    const element = target.current!;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    observer.observe(element.closest("article") ?? element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible || download) return;
    try {
      const url = asset
        ? options.resolveAssetUrl?.(asset.id, sessionId)
        : source && /^https:\/\//i.test(source)
          ? source
          : undefined;
      setResource(url ?? "failed");
    } catch {
      setResource("failed");
    }
  }, [asset, source, sessionId, options, attempt, visible, download]);

  const unavailable = () => setResource("failed");
  const retry = () => {
    setResource(undefined);
    setAttempt((current) => current + 1);
  };
  let content: ReactNode;
  if (download && asset)
    content = (
      <button type="button" className="chat-file" onClick={() => download(asset, sessionId)}>
        <File />
        {title}
        <Download />
      </button>
    );
  else if (kind === "audio")
    content = (
      <AudioChip
        key={`${attempt}:${resource ?? ""}`}
        name={title}
        src={resource && resource !== "failed" ? resource : undefined}
        failed={resource === "failed"}
        onRetry={retry}
        onError={unavailable}
      />
    );
  else if (!resource) content = <span className="chat-asset-placeholder">{title}</span>;
  else if (resource === "failed")
    content = (
      <span className="chat-asset-placeholder">
        {title} ·{" "}
        {kind === "image" && options.offline
          ? cardTexts(resolveVoiceLocale(globalThis.navigator?.language)).offlineImage
          : "Unavailable"}{" "}
        <button type="button" aria-label={`Retry ${title}`} onClick={retry}>
          <RefreshCw />
        </button>
      </span>
    );
  else if (kind === "html" && asset) content = <HtmlCard url={resource} asset={asset} />;
  else if (kind === "image")
    content = (
      <PreviewableImage
        url={resource}
        title={title}
        mime={asset?.mime}
        options={options}
        onError={unavailable}
      />
    );
  else if (kind === "video")
    content = (
      <Video
        url={resource}
        title={title}
        mime={asset?.mime}
        options={options}
        onError={unavailable}
      />
    );
  else
    content = (
      <a className="chat-file" href={resource} download={title}>
        <File />
        {title}
        <Download />
      </a>
    );
  return (
    <span ref={target} className={`chat-media chat-media--${kind}`}>
      {content}
    </span>
  );
}
