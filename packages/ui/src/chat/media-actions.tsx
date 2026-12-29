import { useEffect, useState } from "react";
import { Check, Copy, Download, Share2 } from "lucide-react";
import type { ChatTimelineOptions, MediaAction, OpenMedia } from "./model.ts";

const icons = { save: Download, share: Share2, copy: Copy };
const SAID_MS = 3000;

/** Buttons for a picture or video, and a line that says how the last one went. */
export function useMediaActions(media: OpenMedia | undefined, options: ChatTimelineOptions) {
  const [running, setRunning] = useState<string>();
  const [result, setResult] = useState<{ said: string; label: string; failed: boolean }>();
  useEffect(() => {
    if (!result || result.failed) return;
    const reset = setTimeout(() => setResult(undefined), SAID_MS);
    return () => clearTimeout(reset);
  }, [result]);

  async function run({ label, run: act }: MediaAction, target: OpenMedia) {
    setRunning(label);
    setResult(undefined);
    try {
      const said = await act({ ...target, url: await portableUrl(target.url) });
      if (said) setResult({ said, label, failed: false });
    } catch (error) {
      const said = error instanceof Error && error.message;
      setResult({ said: said || `${label} did not work. Try again.`, label, failed: true });
    } finally {
      setRunning(undefined);
    }
  }

  const actions = media ? (options.mediaActions?.(media) ?? []) : [];
  const buttons = actions.map((action) => {
    const Icon = result?.label === action.label && !result.failed ? Check : icons[action.icon];
    return (
      <button
        key={action.label}
        type="button"
        aria-label={action.label}
        title={action.label}
        aria-busy={running === action.label}
        // A disabled button would lose the focus, and with it the keys of the viewer.
        aria-disabled={running !== undefined}
        onClick={() => {
          if (running === undefined) void run(action, media!);
        }}
      >
        <Icon />
      </button>
    );
  });
  // A screen reader announces only what changes in a line that is there already.
  const note = (actions.length > 0 || result) && (
    <span className="chat-media-note" role="status" data-failed={result?.failed || undefined}>
      {result?.said}
    </span>
  );
  return { buttons, note, failed: result?.failed ?? false };
}

/** The source of each diagram on the page, by the address of its image. */
export const drawings = new Map<string, string>();
/** In the style of a diagram, so that its image follows the appearance of the app. */
export const FOLLOWS_APPEARANCE = "color-scheme: light dark;";

/**
 * Only this page can read an address of its own, and no gallery shows SVG. So a diagram becomes a
 * PNG. A canvas follows the system instead of the app, so the appearance is written into it.
 */
async function portableUrl(url: string) {
  const drawing = drawings.get(url);
  if (drawing === undefined) return url;
  const { colorScheme } = getComputedStyle(document.documentElement);
  const svg = drawing.replace(FOLLOWS_APPEARANCE, `color-scheme: ${colorScheme};`);
  const image = new Image();
  image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  await image.decode();

  const canvas = document.createElement("canvas");
  // Lines and letters stay sharp on a phone.
  canvas.width = image.naturalWidth * 3;
  canvas.height = image.naturalHeight * 3;
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
}
