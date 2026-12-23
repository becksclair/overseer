import { X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, type RefObject } from "react";

/** Narrow or short screens show pickers as a bottom sheet instead of an anchored popover. */
const SHEET_QUERY = "(max-width: 640px), (max-height: 480px)";
const DISMISS_DRAG_PX = 44;

export function isSheetLayout(): boolean {
  return matchMedia(SHEET_QUERY).matches;
}

/**
 * Dismisses an open picker or sample once its field is hidden or removed. Hosts rebuild their
 * settings around the native select, so React is never told that the field has gone.
 */
export function useDismissWhenGone(
  anchor: RefObject<HTMLElement | null>,
  active: boolean,
  dismiss: () => void,
) {
  const onGone = useEffectEvent(dismiss);
  useEffect(() => {
    if (!active || !anchor.current) return;
    // Removing or hiding an element resizes it to nothing, which the observer reports.
    const observer = new ResizeObserver(([entry]) => {
      if (entry!.target.getClientRects().length === 0) onGone();
    });
    observer.observe(anchor.current);
    return () => observer.disconnect();
  }, [anchor, active]);
}

/** A bottom sheet's title and close button. Dragging it down dismisses `panel`. */
export function SheetHeader({
  title,
  titleId,
  panel,
  onClose,
}: {
  title: string;
  titleId?: string;
  panel: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const startY = useRef<number | undefined>(undefined);
  const settle = (dismiss: boolean) => {
    startY.current = undefined;
    panel.current?.style.removeProperty("translate");
    if (dismiss) onClose();
  };

  return (
    <div
      className="ui-sheet-header"
      onPointerDown={(event) => {
        if ((event.target as Element).closest("button")) return;
        startY.current = event.clientY;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (startY.current === undefined) return;
        const offset = Math.max(0, event.clientY - startY.current);
        panel.current?.style.setProperty("translate", `0 ${offset}px`);
      }}
      onPointerUp={(event) => {
        if (startY.current === undefined) return;
        settle(event.clientY - startY.current > DISMISS_DRAG_PX);
      }}
      onPointerCancel={() => settle(false)}
    >
      <strong id={titleId}>{title}</strong>
      <button type="button" aria-label={`Close ${title}`} onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </div>
  );
}
