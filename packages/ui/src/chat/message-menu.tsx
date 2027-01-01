import { cardTexts } from "../card-texts.ts";
import type { VoiceLocale } from "@overseer/protocol";
import { Copy, Ellipsis, Languages, Square, TextSelect, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../dropdown-menu.tsx";
import { type IdentifiedRow, rowTime } from "./model.ts";
import { MessageTime } from "./parts.tsx";
import type { MessageReader, Translator } from "./read-aloud.ts";

/** How a menu was asked for, and where it goes. */
export type MenuRequest = {
  rowId: string;
  x: number;
  y: number;
  by: "touch" | "mouse" | "button";
  /** What was selected in the message before. */
  selected?: string;
};

export type ReadingVoice = {
  reader: MessageReader;
  /** Reads it as it is, or in the language of a translator. */
  start: (row: IdentifiedRow, translator?: Translator) => void;
  translators: (row: IdentifiedRow) => readonly Translator[];
  /** Why this message cannot be read aloud now. */
  blocked: (row: IdentifiedRow) => string | undefined;
};

export const messageText = (row: IdentifiedRow) =>
  row.speaker ? `${row.speaker}: ${row.text}` : row.text;

/** The way to the menu for a keyboard and a screen reader. Seen only while it has the focus. */
export function MessageMenuButton({
  language,
  onOpen,
}: {
  language?: VoiceLocale | undefined;
  onOpen: (place: Pick<MenuRequest, "x" | "y" | "by">) => void;
}) {
  return (
    <button
      type="button"
      className="chat-message-more"
      aria-label={cardTexts(language).chat.actions}
      aria-haspopup="menu"
      onClick={({ currentTarget }) => {
        const { left, bottom } = currentTarget.getBoundingClientRect();
        onOpen({ x: left, y: bottom, by: "button" });
      }}
    >
      <Ellipsis aria-hidden="true" />
    </button>
  );
}

/** What can be done with one message. It opens where the message was pressed. */
export function MessageMenu({
  language,
  request: { x, y, by, selected },
  row,
  voice,
  onSelectText,
  onOpenChange,
  onClosed,
}: {
  language?: VoiceLocale | undefined;
  request: MenuRequest;
  /** The message as it is now. It can change while the menu is open. */
  row: IdentifiedRow;
  voice?: ReadingVoice;
  onSelectText: (rowId: string) => void;
  onOpenChange?: (open: boolean) => void;
  onClosed: () => void;
}) {
  const texts = cardTexts(language).chat;
  const [open, setOpen] = useState(true);
  const [copyFailed, setCopyFailed] = useState(false);
  const opener = useRef(document.activeElement);
  const at = rowTime(row);
  const reading = voice?.reader.read();
  const isReadBy = (translator?: Translator) =>
    reading?.message.rowId === row.id &&
    reading.phase !== "failed" &&
    reading.message.translator?.id === translator?.id;

  useEffect(() => {
    onOpenChange?.(true);
    const close = () => setOpen(false);
    window.addEventListener("overseer-back", close);
    return () => {
      window.removeEventListener("overseer-back", close);
      onOpenChange?.(false);
    };
  }, [onOpenChange]);

  async function write(event: Event, text: string) {
    event.preventDefault();
    try {
      await navigator.clipboard.writeText(text);
      setOpen(false);
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <span className="chat-menu-place" style={{ left: x, top: y }} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="chat-menu"
        data-by={by}
        align="start"
        collisionPadding={12}
        sideOffset={by === "touch" ? 14 : 2}
        aria-label={texts.actions}
        onContextMenu={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // With a finger or a mouse nothing had the focus that anyone would miss.
          if (by === "button" && opener.current instanceof HTMLElement)
            opener.current.focus({ preventScroll: true });
          onClosed();
        }}
      >
        {at !== undefined && (
          <DropdownMenuLabel className="chat-menu-time">
            <MessageTime language={language} at={at} />
          </DropdownMenuLabel>
        )}
        {voice &&
          row.text &&
          [undefined, ...voice.translators(row)].map((translator) => {
            const isRead = isReadBy(translator);
            const blocked = isRead ? undefined : voice.blocked(row);
            const Icon = isRead ? Square : translator ? Languages : Volume2;
            const label = translator ? texts.readIn[translator.language] : texts.read;
            const note = translator?.name ?? blocked;
            return (
              <DropdownMenuItem
                key={translator?.id ?? ""}
                disabled={blocked !== undefined}
                onSelect={() => (isRead ? voice.reader.stop() : voice.start(row, translator))}
              >
                <Icon aria-hidden="true" />
                <span>
                  {isRead ? texts.stop : label}
                  {note && <small>{note}</small>}
                </span>
              </DropdownMenuItem>
            );
          })}
        {selected && (
          <DropdownMenuItem onSelect={(event) => void write(event, selected)}>
            <Copy aria-hidden="true" />
            {texts.selection}
          </DropdownMenuItem>
        )}
        {row.text && (
          <DropdownMenuItem onSelect={(event) => void write(event, messageText(row))}>
            <Copy aria-hidden="true" />
            <span role={copyFailed ? "alert" : undefined}>
              {copyFailed ? texts.copyFailed : selected ? texts.copyMessage : texts.copy}
            </span>
          </DropdownMenuItem>
        )}
        {by === "touch" && row.text && (
          <DropdownMenuItem onSelect={() => onSelectText(row.id)}>
            <TextSelect aria-hidden="true" />
            {texts.select}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
