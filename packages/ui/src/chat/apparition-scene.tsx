import { Children, type ReactNode, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { apparitionMarker, apparitionStateSchema, type ApparitionState } from "@overseer/protocol";
import type { ChatTimelineOptions } from "./model.ts";

type Snapshot = Extract<ApparitionState, { id: string }>;

type RequestScene = NonNullable<ChatTimelineOptions["apparition"]>;
export function embedApparitionScenes(
  children: ReactNode,
  request?: RequestScene,
  unavailable?: string,
) {
  return Children.map(children, (child) => {
    if (typeof child !== "string") return child;
    return child.split(apparitionMarker).map((part, index) => {
      if (index % 2 === 0) return part;
      if (!request) return "Open this scene in Overseer on desktop.";
      return (
        <ApparitionScene
          key={index + part}
          id={part.toLowerCase()}
          request={request}
          unavailable={unavailable}
        />
      );
    });
  });
}

const labels = {
  loading: "Loading scene…",
  pending: "Waiting for confirmation…",
  refreshing: "Updating scene…",
  offline: "Scene unavailable. Retrying…",
  ready: "",
};

function ApparitionScene({
  id,
  request,
  unavailable,
}: {
  id: string;
  request: RequestScene;
  unavailable: string | undefined;
}) {
  const root = useRef<HTMLSpanElement>(null);
  const interaction = useRef<AbortController | null>(null);
  useEffect(() => () => interaction.current?.abort(), []);
  const [closed, setClosed] = useState(false);
  const [visible, setVisible] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [status, setStatus] = useState<keyof typeof labels>("loading");
  const pending = status === "pending";
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const node = root.current;
    if (!node || closed) return;
    let inView = false;
    const update = () =>
      setVisible(
        inView &&
          !document.hidden &&
          (node.checkVisibility?.({ visibilityProperty: true }) ??
            getComputedStyle(node).visibility === "visible"),
      );
    const observer = new IntersectionObserver(([entry]) => {
      inView = !!entry?.isIntersecting;
      update();
    });
    observer.observe(node);
    // A collapsed drawer can stay in the viewport. Mobile hides the feed around the conversation.
    const conversation = node.closest(".thread-feed") ?? node.closest(".conversation");
    const drawer = new MutationObserver(update);
    if (conversation)
      drawer.observe(conversation, { attributes: true, attributeFilter: ["aria-hidden"] });
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      drawer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [closed]);

  useEffect(() => {
    if (!visible || pending || closed) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let revision: number | undefined;
    async function read() {
      try {
        const state = apparitionStateSchema.parse(await request({ id, revision }));
        if (stopped) return;
        if ("scene" in state) {
          if (state.id !== id) throw new Error("Unexpected scene");
          revision = state.revision;
          setSnapshot(state);
        }
        setStatus("ready");
      } catch {
        if (!stopped) {
          if (unavailable) setSnapshot(undefined);
          setStatus("offline");
        }
        revision = undefined;
      }
      if (!stopped) timer = setTimeout(read, 2000);
    }
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [visible, pending, closed, id, request, unavailable]);

  useEffect(() => {
    const node = root.current;
    if (!node || !visible || closed || !snapshot) return;
    const { revision, scene } = snapshot;
    const report = (clear = false) => {
      const items = clear
        ? []
        : Array.from(node.querySelectorAll<HTMLElement>("[data-scene-item]")).flatMap((element) => {
            const rect = element.getBoundingClientRect();
            const bounds: [number, number, number, number] = [
              Math.round(Math.max(0, rect.left)),
              Math.round(Math.max(0, rect.top)),
              Math.round(Math.min(innerWidth, rect.right)),
              Math.round(Math.min(innerHeight, rect.bottom)),
            ];
            if (
              bounds[0] >= bounds[2] ||
              bounds[1] >= bounds[3] ||
              !element.contains(
                document.elementFromPoint((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2),
              )
            )
              return [];
            return [{ id: element.dataset.sceneItem!, bounds }];
          });
      void request({ type: "layout", id, revision, selected: scene.selected, items }).catch(
        () => {},
      );
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        report();
      }, 100);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(node);
    window.addEventListener("scroll", schedule, true);
    const heartbeat = setInterval(schedule, 2000);
    schedule();
    return () => {
      clearInterval(heartbeat);
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener("scroll", schedule, true);
      report(true);
    };
  }, [snapshot, visible, closed, id, request]);

  const disabled = status !== "ready";
  async function interact(itemId: string, actionId?: string) {
    if (disabled || !snapshot || interaction.current) return;
    const controller = new AbortController();
    interaction.current = controller;
    setStatus("pending");
    setFailed(false);
    try {
      const args = { id, revision: snapshot.revision, itemId };
      await request(
        actionId ? { ...args, type: "action", actionId } : { ...args, type: "select" },
        controller.signal,
      );
    } catch {
      setFailed(true);
    } finally {
      interaction.current = null;
      setStatus("refreshing");
    }
  }

  if (closed) return null;
  return (
    <span ref={root} role="group" aria-label="Apparition" className="chat-scene">
      <SceneContent
        snapshot={snapshot}
        status={status}
        unavailable={unavailable}
        failed={failed}
        interact={interact}
        close={() => {
          interaction.current?.abort();
          setClosed(true);
        }}
      />
    </span>
  );
}

export function SceneContent({
  snapshot,
  status,
  unavailable,
  failed,
  interact,
  close,
}: {
  snapshot: Snapshot | undefined;
  status: keyof typeof labels;
  unavailable: string | undefined;
  failed: boolean;
  interact: (itemId: string, actionId?: string) => void;
  close: () => void;
}) {
  if (status === "offline" && unavailable) return <span role="status">{unavailable}</span>;
  const disabled = status !== "ready";
  const items = snapshot?.scene.items;
  const selected = items?.find((item) => item.id === snapshot?.scene.selected);
  return (
    <>
      <span className="chat-scene-heading">
        <strong>{snapshot?.title || "Apparition"}</strong>
        <button type="button" aria-label="Close scene" onClick={close}>
          <X />
        </button>
      </span>
      {snapshot?.body && <span>{snapshot.body}</span>}
      {items && (
        <span className="chat-scene-items">
          {items.map((item) => (
            <button
              type="button"
              key={item.id}
              data-scene-item={item.id}
              aria-pressed={selected === item}
              disabled={disabled}
              onClick={() => void interact(item.id)}
            >
              {item.image && <img src={item.image} alt="" />}
              <strong>{item.title}</strong>
              {item.subtitle && <small>{item.subtitle}</small>}
            </button>
          ))}
        </span>
      )}
      {selected?.detail && <span>{selected.detail}</span>}
      {selected?.actions?.length ? (
        <span className="chat-scene-actions">
          {selected.actions.map((action) => (
            <button
              key={action.id}
              type="button"
              disabled={disabled}
              onClick={() => void interact(selected.id, action.id)}
            >
              {action.label}
            </button>
          ))}
        </span>
      ) : null}
      <span role="status">
        {labels[status] || (failed && "Interaction unconfirmed. Check the latest selection.")}
      </span>
    </>
  );
}
