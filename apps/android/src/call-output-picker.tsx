import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { setOutputMenuOpen, type CallAudioState } from "./call-audio.ts";

function OutputMenu({
  state,
  selectRoute,
}: {
  state: CallAudioState;
  selectRoute: (route: string) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const selected = state.routes.find((route) => route.id === state.selection);
  useEffect(() => {
    const menu = popup.current!;
    const button = trigger.current!;
    const position = () => {
      if (!menu.open) return;
      const rect = button.getBoundingClientRect();
      const gap = 8;
      const left = Math.max(
        gap,
        Math.min(
          window.innerWidth - menu.offsetWidth - gap,
          rect.left + (rect.width - menu.offsetWidth) / 2,
        ),
      );
      const above = rect.top - menu.offsetHeight - gap;
      menu.style.left = left + "px";
      menu.style.top =
        (above >= gap
          ? above
          : Math.max(
              gap,
              Math.min(rect.bottom + gap, window.innerHeight - menu.offsetHeight - gap),
            )) + "px";
    };
    const dismiss = () => {
      if (menu.open) menu.close();
    };
    window.addEventListener("overseerDismissAudioOutput", dismiss);
    const size = new ResizeObserver(position);
    size.observe(menu);
    window.addEventListener("resize", position);
    return () => {
      size.disconnect();
      window.removeEventListener("overseerDismissAudioOutput", dismiss);
      if (menu.open) void setOutputMenuOpen(state.id, false);
      window.removeEventListener("resize", position);
    };
  }, [state.id]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="call-audio-button"
        title={selected ? `Audio output, ${selected.label}` : "Audio output"}
        aria-controls="call-output-menu"
        onClick={() => {
          const menu = popup.current!;
          menu.showModal();
          setOpen(true);
          void setOutputMenuOpen(state.id, true);
          menu.querySelector<HTMLButtonElement>('button[aria-checked="true"]')?.focus();
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={selected ? `Audio output, ${selected.label}` : "Audio output"}
        disabled={!state.routes.length}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m11 4-6 5H2v6h3l6 5zM15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14" />
        </svg>
      </button>
      <dialog
        id="call-output-menu"
        ref={popup}
        onClose={() => {
          setOpen(false);
          void setOutputMenuOpen(state.id, false);
        }}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const rect = event.currentTarget.getBoundingClientRect();
          if (
            event.clientX < rect.left ||
            event.clientX >= rect.right ||
            event.clientY < rect.top ||
            event.clientY >= rect.bottom
          )
            event.currentTarget.close();
        }}
        className="call-output-popup action-menu"
        aria-label="Audio output"
        onKeyDown={(event) => {
          const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
          if (!keys.includes(event.key)) return;
          event.preventDefault();
          const items = Array.from(event.currentTarget.querySelectorAll("button"));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }}
      >
        {/* The menu stays mounted. An open menu claims Escape, so a closed one must not look open. */}
        <div role={open ? "menu" : undefined} aria-label={open ? "Audio output" : undefined}>
          {state.routes.map((route) => (
            <button
              key={route.id}
              type="button"
              role="menuitemradio"
              aria-checked={route.id === state.selection}
              onClick={() => {
                popup.current?.close();
                trigger.current?.focus();
                selectRoute(route.id);
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                {route.id === "phone" ? (
                  <path d="m11 4-6 5H2v6h3l6 5zM15 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14" />
                ) : (
                  <path d="M3 15v-3a9 9 0 0 1 18 0v3M3 14h4v7H5a2 2 0 0 1-2-2zm18 0h-4v7h2a2 2 0 0 0 2-2z" />
                )}
              </svg>
              <span>{route.label}</span>
              {route.id === state.selection && (
                <span className="route-check" aria-hidden="true">
                  ✓
                </span>
              )}
            </button>
          ))}
        </div>
      </dialog>
    </>
  );
}

export function mountCallOutputPicker(host: HTMLElement, selectRoute: (route: string) => void) {
  const root = createRoot(host);
  return (state?: CallAudioState) =>
    root.render(state ? <OutputMenu state={state} selectRoute={selectRoute} /> : null);
}
