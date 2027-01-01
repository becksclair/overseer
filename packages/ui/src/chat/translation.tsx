import { X } from "lucide-react";
import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { cardTexts } from "../card-texts.ts";
import { CopyButton } from "./copy-button.tsx";
import type { MessageReader } from "./read-aloud.ts";

/** Brings a translation into view, once for each, and looks again when it is whole. */
export type Reveal = (panel: HTMLElement, id: string) => void;

/** What was translated of a message, under the original, to read along. */
export function MessageTranslation({
  rowId,
  reader,
  reveal,
  children,
}: {
  rowId: string;
  reader: MessageReader;
  reveal: Reveal;
  /** Shows the text like the message itself. */
  children: (text: string) => ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const read = () => {
    const current = reader.translation();
    return current?.rowId === rowId ? current : undefined;
  };
  const translation = useSyncExternalStore(reader.subscribe, read, read);
  const { id, isWhole } = translation ?? {};
  useLayoutEffect(() => {
    if (id) reveal(panel.current!, id);
  }, [id, isWhole, reveal]);
  if (!translation) return;

  const { text, translator } = translation;
  const texts = cardTexts(reader.language?.()).chat;
  const label = `${texts.languages[translator.language]} · ${translator.name}`;
  return (
    <section ref={panel} className="chat-translation" aria-label={label} aria-busy={!isWhole}>
      <header>
        <span>{label}</span>
        {isWhole && <CopyButton label={texts.copyTranslation} value={() => text} />}
        <button
          type="button"
          aria-label={texts.closeTranslation}
          title={texts.closeTranslation}
          onClick={() => reader.hideTranslation()}
        >
          <X aria-hidden="true" />
        </button>
      </header>
      <div lang={translator.language} aria-live="polite">
        {children(text)}
      </div>
    </section>
  );
}
