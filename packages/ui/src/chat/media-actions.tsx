import { useState } from "react";
import { Check, Copy, Download, Share2 } from "lucide-react";
import type { ChatTimelineOptions, MediaAction, OpenMedia } from "./model.ts";

const icons = { save: Download, share: Share2, copy: Copy };
const SAID_MS = 3000;

/** The last save or share of one picture. Without `said` it still runs. */
interface Attempt {
  label: string;
  title: string;
  said?: string;
  failed?: true;
}

/**
 * Buttons for a picture or video, and a line that says how the last one went. Each picture keeps its
 * own, because the reader can go on to the next one before it is done. Without a picture the line
 * says what failed.
 */
export function useMediaActions(media: OpenMedia | undefined, options: ChatTimelineOptions) {
  const [attempts, setAttempts] = useState<Record<string, Attempt | undefined>>({});

  async function run({ label, run: act }: MediaAction, target: OpenMedia) {
    const { url, title } = target;
    const put = (attempt?: Attempt) => setAttempts((all) => ({ ...all, [url]: attempt }));
    put({ label, title });
    try {
      const said = await act({ ...target, url: await portableUrl(url) });
      if (!said) return put();
      const done = { label, title, said };
      put(done);
      setTimeout(
        () => setAttempts((all) => (all[url] === done ? { ...all, [url]: undefined } : all)),
        SAID_MS,
      );
    } catch (error) {
      const said = error instanceof Error && error.message;
      put({ label, title, said: said || `${label} did not work. Try again.`, failed: true });
    }
  }

  if (!media) {
    const failures = Object.values(attempts).filter((attempt) => attempt?.failed);
    const note = failures.length > 0 && (
      <span className="chat-media-note" role="status" data-failed>
        {failures
          .map((attempt) => [attempt!.title, attempt!.said].filter(Boolean).join(": "))
          .join("\n")}
      </span>
    );
    return { buttons: [], note };
  }

  const attempt = attempts[media.url];
  const running = attempt !== undefined && attempt.said === undefined;
  const actions = options.mediaActions?.(media) ?? [];
  const buttons = actions.map((action) => {
    const own = attempt?.label === action.label;
    const Icon = own && attempt.said && !attempt.failed ? Check : icons[action.icon];
    return (
      <button
        key={action.label}
        type="button"
        aria-label={action.label}
        title={action.label}
        aria-busy={own && running}
        // A disabled button would lose the focus, and with it the keys of the viewer.
        aria-disabled={running}
        onClick={() => {
          if (!running) void run(action, media);
        }}
      >
        <Icon />
      </button>
    );
  });
  // A screen reader announces only what changes in a line that is there already.
  const note = actions.length > 0 && (
    <span className="chat-media-note" role="status" data-failed={attempt?.failed}>
      {attempt?.said}
    </span>
  );
  return { buttons, note };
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
