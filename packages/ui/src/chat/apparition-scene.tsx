import {
  Children,
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { X } from "lucide-react";
import { apparitionMarker, apparitionStateSchema, type ApparitionState } from "@overseer/protocol";
import type { ChatTimelineOptions } from "./model.ts";

type Snapshot = Extract<ApparitionState, { id: string }>;

type RequestScene = NonNullable<ChatTimelineOptions["apparition"]>;
export function embedApparitionScenes(
  children: ReactNode,
  request?: RequestScene,
  activity?: ChatTimelineOptions["sceneActivity"],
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
          activity={activity}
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
  refused: "Scene unavailable on this device.",
  ready: "",
};

const desktop = () => undefined;
const noSubscription = () => () => {};

const fastPoll = 2000;

export function scenePollDelay(
  previous: number,
  outcome: "changed" | "unchanged" | "error",
  onCall: boolean,
) {
  if (outcome === "changed" || (onCall && outcome === "unchanged")) return fastPoll;
  return Math.min(30000, Math.max(fastPoll, previous * 2));
}

export function ApparitionScene({
  id,
  request,
  activity,
}: {
  id: string;
  request: RequestScene;
  activity: ChatTimelineOptions["sceneActivity"];
}) {
  const root = useRef<HTMLSpanElement>(null);
  const interaction = useRef<AbortController | null>(null);
  const nextRead = useRef(0);
  const watched = useRef<{ revision: number; since: number } | undefined>(undefined);
  const changed = useRef<((immediate: boolean) => void) | undefined>(undefined);
  useEffect(() => () => interaction.current?.abort(), []);
  const [closed, setClosed] = useState(false);
  const mobile = useSyncExternalStore(
    activity?.subscribe ?? noSubscription,
    activity?.read ?? desktop,
    desktop,
  );
  const [inViewport, setVisible] = useState(false);
  const visible = inViewport && !mobile?.covered;
  const connection = mobile?.connection;
  const offline = !!mobile && !connection;
  const [refused, setRefused] = useState<object>();
  const denied = !!refused && refused === connection;
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [status, setStatus] = useState<keyof typeof labels>("loading");
  const pending = status === "pending";
  const [failed, setFailed] = useState(false);
  const reportLayout = !mobile || (mobile.onCall && !offline && status !== "offline");
  const handleRefusal = useCallback(
    (error: unknown) => {
      if (!activity?.refused(error) || !connection || connection !== activity.read().connection)
        return false;
      setSnapshot(undefined);
      setRefused(connection);
      setStatus("refused");
      return true;
    },
    [activity, connection],
  );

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
    if (!visible) {
      setRefused(undefined);
      return;
    }
    if (pending || closed || denied || offline) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision: number | undefined;
    let delay = fastPoll;
    let retrying = false;
    let wakeAfterRead = false;
    // The timer and conversation events share one deadline, even across a visibility change.
    function schedule() {
      clearTimeout(timer);
      const wait = nextRead.current - performance.now();
      if (wait > 0) timer = setTimeout(schedule, Math.ceil(wait));
      else void read();
    }
    async function read() {
      timer = undefined;
      wakeAfterRead = false;
      if (mobile) nextRead.current = performance.now() + fastPoll;
      try {
        const state = apparitionStateSchema.parse(await request({ id, revision }));
        if (stopped) return;
        if ("scene" in state) {
          if (state.id !== id) throw new Error("Unexpected scene");
          revision = state.revision;
          setSnapshot(state);
        }
        if (mobile)
          delay = scenePollDelay(delay, "scene" in state ? "changed" : "unchanged", mobile.onCall);
        retrying = false;
        setStatus("ready");
      } catch (error) {
        if (stopped || handleRefusal(error)) return;
        setStatus("offline");
        revision = undefined;
        if (mobile) delay = scenePollDelay(retrying ? delay : 0, "error", mobile.onCall);
        retrying = true;
      }
      if (wakeAfterRead && !retrying) schedule();
      else timer = setTimeout(poll, delay);
    }
    function poll() {
      // During a scroll, successive layouts replace their watches. Keep polling
      // until one has covered an entire read interval.
      if (
        watched.current &&
        watched.current.revision === revision &&
        performance.now() - watched.current.since >= fastPoll &&
        !retrying
      )
        timer = setTimeout(poll, delay);
      else schedule();
    }
    changed.current = (immediate) => {
      if (retrying || stopped) return;
      if (immediate) nextRead.current = 0;
      if (timer === undefined) wakeAfterRead = true;
      else schedule();
    };
    schedule();
    const unsubscribe = activity?.onConversationChange(() => {
      if (retrying) return;
      if (timer === undefined) wakeAfterRead = true;
      else schedule();
    });
    return () => {
      stopped = true;
      changed.current = undefined;
      unsubscribe?.();
      clearTimeout(timer);
    };
  }, [visible, pending, closed, id, request, activity, mobile, denied, offline, handleRefusal]);

  // Cleanup belongs to the old layout. Never send it through a replacement connection.
  const mayClearLayout = useEffectEvent((owner?: object) => !denied && owner === connection);
  useEffect(() => {
    const node = root.current;
    if (!node || !visible || closed || !snapshot || !reportLayout) return;
    const { revision, scene } = snapshot;
    let stopped = false;
    let sent = 0;
    let awaitingReceipt = false;
    let last: string | undefined;
    let lease: { renew(): Promise<boolean>; stop(): void } | undefined;
    function release() {
      lease?.stop();
      lease = undefined;
      awaitingReceipt = false;
      watched.current = undefined;
    }
    function lost(immediate = true) {
      if (stopped || !lease) return;
      release();
      changed.current?.(immediate);
    }
    const report = (clear = false, heartbeat = false) => {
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
      // Measure again even for a stationary scene. A covered item or a scroll can
      // change what the caller is pointing at without changing the scene revision.
      const bounds = activity?.watchLayout ? JSON.stringify(items) : undefined;
      // Scroll and resize can arrive before a receipt. Only the next heartbeat
      // needs another observation if the measured layout is still identical.
      if (!clear && lease && last === bounds && !heartbeat) return;
      if (!clear && heartbeat && awaitingReceipt) lost(false);
      if (!clear && lease && last === bounds) {
        const active = lease;
        awaitingReceipt = true;
        void active
          .renew()
          .catch(() => false)
          .then((ok) => {
            if (!ok && lease === active) lost(false);
          });
        return;
      }
      release();
      last = bounds;
      const attempt = ++sent;
      void request({ type: "layout", id, revision, selected: scene.selected, items }).then(
        (result) => {
          if (
            stopped ||
            attempt !== sent ||
            !activity?.watchLayout ||
            !items.length ||
            !result ||
            typeof result !== "object" ||
            !("watch" in result) ||
            typeof result.watch !== "string"
          )
            return;
          lease = activity.watchLayout(result.watch, lost, () => {
            awaitingReceipt = false;
          });
          watched.current = { revision, since: performance.now() };
        },
        (error) => {
          if (!stopped) handleRefusal(error);
        },
      );
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatDue = false;
    const schedule = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        const due = heartbeatDue;
        heartbeatDue = false;
        report(false, due);
      }, 100);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(node);
    window.addEventListener("scroll", schedule, true);
    const heartbeat = setInterval(() => {
      heartbeatDue = true;
      schedule();
    }, fastPoll);
    schedule();
    return () => {
      stopped = true;
      release();
      clearInterval(heartbeat);
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener("scroll", schedule, true);
      if (mayClearLayout(connection)) report(true);
    };
  }, [snapshot, visible, closed, id, request, reportLayout, connection, handleRefusal, activity]);

  const disabled = offline || status !== "ready";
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
      setStatus("refreshing");
    } catch (error) {
      if (handleRefusal(error)) return;
      setFailed(true);
      setStatus("refreshing");
    } finally {
      // A tap needs its own immediate refresh, even just after a poll.
      nextRead.current = 0;
      interaction.current = null;
    }
  }

  if (closed) return null;
  return (
    <span ref={root} role="group" aria-label="Apparition" className="chat-scene">
      <SceneContent
        snapshot={snapshot}
        status={offline ? "offline" : status}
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
  failed,
  interact,
  close,
}: {
  snapshot: Snapshot | undefined;
  status: keyof typeof labels;
  failed: boolean;
  interact: (itemId: string, actionId?: string) => void;
  close: () => void;
}) {
  if (status === "refused") return <span role="status">{labels[status]}</span>;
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
