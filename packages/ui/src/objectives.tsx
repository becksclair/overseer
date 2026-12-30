import type { ObjectiveRef } from "@overseer/protocol";
import { Target } from "lucide-react";
import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  createObjectivesFeed,
  type ObjectiveBridge,
  type ObjectiveLinksSource,
  type ShowObjectiveMessage,
} from "./objectives-api.ts";
import { ObjectivesPanel } from "./objectives-panel.tsx";

export function ObjectiveLinks({
  source,
  references,
}: {
  source: ObjectiveLinksSource;
  references: readonly ObjectiveRef[];
}) {
  const list = useSyncExternalStore(source.subscribe, source.snapshot);
  return references.map(({ id }) => {
    const objective = list.find((item) => item.id === id);
    return (
      objective && (
        <button
          className="objective-link"
          key={id}
          type="button"
          aria-haspopup="dialog"
          onClick={() => source.open(id)}
        >
          <Target size={16} aria-hidden="true" />
          {objective.title}
        </button>
      )
    );
  });
}

export function mountObjectives(
  host: HTMLElement,
  options: {
    request: ObjectiveBridge;
    showMessage: ShowObjectiveMessage;
    onOpenChange?(open: boolean): void;
  },
) {
  const root = createRoot(host);
  const feed = createObjectivesFeed(options.request, (needed) => {
    if (needed) timer ??= setInterval(refresh, 30_000);
    else {
      clearInterval(timer);
      timer = undefined;
    }
  });
  let panel: { id?: string } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  function show(next?: { id?: string }) {
    if (!!next !== !!panel) options.onOpenChange?.(!!next);
    panel = next;
    render();
  }
  function render() {
    const list = feed.snapshot();
    host.hidden = list.length === 0;
    if (host.hidden) {
      if (panel) options.onOpenChange?.(false);
      panel = undefined;
      root.render(null);
      return;
    }
    const waiting = list.some((item) => item.waitingFor?.kind === "owner" && !item.isPaused);
    const label = waiting ? "Objectives, waiting for you" : "Objectives";
    root.render(
      <>
        <button
          type="button"
          className="objectives-trigger"
          title={label}
          aria-label={label}
          data-waiting={waiting || undefined}
          aria-haspopup="dialog"
          onClick={() => show({})}
        >
          <Target size={18} aria-hidden="true" />
          <span>Objectives</span>
        </button>
        {panel &&
          createPortal(
            <ObjectivesPanel
              api={feed.api}
              initialId={panel.id}
              initialObjectives={list}
              onClose={() => show()}
              showMessage={options.showMessage}
            />,
            document.body,
          )}
      </>,
    );
  }
  feed.subscribe(render);
  const refresh = () => {
    if (!document.hidden) void feed.poll();
  };
  function disconnect() {
    feed.disconnect();
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("focus", refresh);
  }
  return {
    subscribe: feed.subscribe,
    snapshot: feed.snapshot,
    open: (id: string) => show({ id }),
    changed: feed.changed,
    returned: feed.returned,
    connected(watch?: string) {
      disconnect();
      void feed.connect(watch);
      document.addEventListener("visibilitychange", refresh);
      window.addEventListener("focus", refresh);
    },
    disconnected: disconnect,
    reset() {
      disconnect();
      feed.reset();
    },
  };
}
