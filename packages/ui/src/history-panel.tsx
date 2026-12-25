import {
  deletionPreviewResponseSchema,
  sessionCatalogPageSchema,
  sessionCatalogStatusSchema,
  type DeletionPreviewResponse,
  type SessionCatalogItem,
  type SessionCatalogStatus,
  type SessionDeletionStatus,
} from "@overseer/protocol";
import { ChevronLeft } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button.tsx";

export type HistoryScope = SessionDeletionStatus["scope"];
export type HistoryChange =
  | { action: "reset"; item: SessionCatalogItem }
  | { action: "delete"; scope: HistoryScope; confirmationToken: string };

export type HistoryApi = {
  /** The daemon's list of the parts, newest first. */
  page(request: { limit: number; cursor?: string }): Promise<unknown>;
  status(): Promise<unknown>;
  preview(scope: HistoryScope): Promise<unknown>;
  retry(deletionOperationId: string): Promise<unknown>;
  /** Sends the command and resolves with its outcome. It rejects with words for the owner. */
  change(change: HistoryChange): Promise<unknown>;
  /** Whether deleting everything also takes what was said on the owner's other devices. */
  deletesAllDevices?: boolean;
  /** Why nothing can be changed now, for example during a call. */
  blocked?(): string | undefined;
};

type Asking =
  | { action: "reset"; item: SessionCatalogItem }
  | { action: "delete"; item?: SessionCatalogItem; preview: DeletionPreviewResponse };

const PAGE = 50;
const REFRESH_MS = 5_000;
const ALL = "all";

const STATES: Record<NonNullable<SessionCatalogItem["library"]>["state"], string> = {
  ready: "Ready",
  working: "Working",
  question: "Waits for your answer",
  approval: "Waits for your approval",
  completed: "Done",
  failed: "Failed",
  cancelled: "Stopped",
};
const BLOCKERS: Record<SessionCatalogStatus["deleteAllBlockers"][number], string> = {
  empty_catalog: "There is nothing to delete.",
  outstanding_work: "Some work still goes on. Finish or stop it before you delete everything.",
  non_finalized_deletion: "Something is still being deleted, or has to be tried again.",
};
const NOT_DELETED: Partial<Record<SessionDeletionStatus["state"], string>> = {
  failed: "That could not be deleted. It is still here, and you can try again.",
  indeterminate: "It is not certain that this was deleted everywhere. Please try again.",
};

/** A deletion that stopped before its end, which the owner can try again. */
const unfinished = ({ deletion }: SessionCatalogItem) =>
  deletion && NOT_DELETED[deletion.state] ? deletion : undefined;

function describe(item: SessionCatalogItem) {
  const { deletion, library, persona, hasOutstandingWork } = item;
  const state = library?.state ?? (hasOutstandingWork ? "working" : "ready");
  const date = new Date(item.updatedAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const words = !deletion ? STATES[state] : unfinished(item) ? "Not deleted yet" : "Deleting…";
  return {
    title: library?.title ?? `Conversation with ${persona.displayName}`,
    detail: `${words} · ${date}`,
  };
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

const everythingOf = ({ deletesAllDevices }: HistoryApi) =>
  `everything from ${deletesAllDevices ? "all your devices" : "this device"}`;

function question(asking: Asking, api: HistoryApi) {
  if (asking.action === "reset")
    return "Reset this part? Everything stays in your chat, but your assistant starts fresh and no longer uses what was said in it.";
  const { sessionCount, targetCount } = asking.preview;
  const what = asking.item ? "this part" : `${everythingOf(api)}, ${plural(sessionCount, "part")}`;
  const others =
    asking.item || api.deletesAllDevices ? "" : " What you said on your other devices stays.";
  const threads = targetCount ? ` ${plural(targetCount, "work thread")} will be removed too.` : "";
  return `Delete ${what}? It disappears from all your devices and cannot be brought back.${others}${threads}`;
}

/** Resetting and deleting parts of the one conversation. Nothing is continued from here. */
export function HistoryPanel({
  api,
  onBack,
  className,
}: {
  api: HistoryApi;
  onBack: () => void;
  className: string;
}) {
  const [items, setItems] = useState<SessionCatalogItem[]>();
  const [status, setStatus] = useState<SessionCatalogStatus>();
  const [pages, setPages] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [asking, setAsking] = useState<Asking>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [offline, setOffline] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<string>(undefined);

  useEffect(() => {
    if (busy) return;
    let active = true;
    let reading = false;
    async function read() {
      const found = new Map<string, SessionCatalogItem>();
      let cursor: string | undefined;
      for (let count = 0; count < pages; count++) {
        const page = sessionCatalogPageSchema.parse(await api.page({ limit: PAGE, cursor }));
        for (const item of page.sessions) found.set(item.sessionId, item);
        cursor = page.nextCursor ?? undefined;
        if (!cursor) break;
      }
      const next = sessionCatalogStatusSchema.parse(await api.status());
      if (!active) return;
      setItems([...found.values()]);
      setHasMore(cursor !== undefined);
      setStatus(next);
      setOffline(false);
    }
    async function refresh() {
      if (!active || reading || document.hidden) return;
      reading = true;
      await read().catch(() => active && setOffline(true));
      reading = false;
    }
    void refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [api, busy, pages]);

  useEffect(() => {
    if (asking || busy || !opener.current) return;
    const target =
      panel.current?.querySelector<HTMLElement>(`[data-opens="${CSS.escape(opener.current)}"]`) ??
      panel.current;
    opener.current = undefined;
    target?.focus();
  }, [asking, busy]);

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Escape" || !asking || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!busy) setAsking(undefined);
  }

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    setDone("");
    try {
      const blocked = api.blocked?.();
      if (blocked) throw new Error(blocked);
      await work();
    } catch (reason) {
      setAsking(undefined);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }
  function finish(deletion: Pick<SessionDeletionStatus, "state"> | undefined) {
    const problem = deletion && NOT_DELETED[deletion.state];
    if (problem) throw new Error(problem);
    setDone(deletion && deletion.state !== "finalized" ? "Deleting…" : "Deleted.");
  }
  const askToReset = (item: SessionCatalogItem) =>
    run(async () => {
      opener.current = `reset-${item.sessionId}`;
      setAsking({ action: "reset", item });
    });
  const askToDelete = (item?: SessionCatalogItem) =>
    run(async () => {
      opener.current = `delete-${item?.sessionId ?? ALL}`;
      const scope: HistoryScope = item
        ? { kind: "session", sessionId: item.sessionId }
        : { kind: "all" };
      const preview = deletionPreviewResponseSchema.parse(await api.preview(scope));
      setAsking({ action: "delete", item, preview });
    });
  const retry = ({ deletionOperationId }: SessionDeletionStatus) =>
    run(async () => finish((await api.retry(deletionOperationId)) as SessionDeletionStatus));
  const confirm = (what: Asking) =>
    run(async () => {
      if (what.action === "reset") {
        await api.change(what);
        setDone("Done. Your assistant starts fresh.");
      } else {
        const { scope, confirmationToken } = what.preview;
        const outcome = await api.change({ action: "delete", scope, confirmationToken });
        finish((outcome as { deletion?: SessionDeletionStatus } | undefined)?.deletion);
      }
      setAsking(undefined);
    });

  const answers = (what: Asking) => (
    <div role="group" aria-label={what.action === "reset" ? "Reset" : "Delete"}>
      <p>{question(what, api)}</p>
      <div className="standing-actions">
        <Button variant="destructive" disabled={busy} onClick={() => void confirm(what)}>
          {what.action === "reset" ? "Reset" : "Delete for good"}
        </Button>
        <Button autoFocus variant="ghost" disabled={busy} onClick={() => setAsking(undefined)}>
          Cancel
        </Button>
      </div>
    </div>
  );

  const allRetry = items?.map(unfinished).find((deletion) => deletion?.scope.kind === "all");
  const blockers = status?.deleteAllBlockers ?? [];
  const canRetryAll = allRetry && blockers.every((blocker) => blocker === "non_finalized_deletion");
  return (
    <aside
      ref={panel}
      tabIndex={-1}
      className={className + " standing-panel history-panel"}
      aria-labelledby="history-title"
      onKeyDown={onKeyDown}
    >
      <div className="standing-heading">
        <Button variant="ghost" size="icon" aria-label="Back to settings" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <h2 id="history-title">History</h2>
      </div>
      <p>
        Your conversation is kept in parts. Here you can reset or delete those from{" "}
        {api.deletesAllDevices
          ? "your computers. Deleting everything also takes what was said on your other devices."
          : "this device."}
      </p>
      {offline && <p role="status">Your history is out of reach right now. Trying again…</p>}
      {error && <p role="alert">{error}</p>}
      {(busy || done || (!items && !offline)) && (
        <p role="status">{busy ? "One moment…" : done || "Loading…"}</p>
      )}
      {items?.length === 0 && <p>Nothing has been said yet.</p>}
      {items?.map((item) => {
        const { title, detail } = describe(item);
        const failed = unfinished(item);
        const isFree = !item.hasOutstandingWork && !item.deletion;
        const isAsked = asking?.item?.sessionId === item.sessionId;
        return (
          <article key={item.sessionId} aria-label={title}>
            <strong>{title}</strong>
            <small data-state={item.deletion?.state}>{detail}</small>
            {isAsked ? (
              answers(asking)
            ) : (
              <div className="standing-actions">
                <Button
                  variant="outline"
                  size="sm"
                  data-opens={`reset-${item.sessionId}`}
                  disabled={busy || !!asking || !isFree || !!item.quarantineReason}
                  onClick={() => void askToReset(item)}
                >
                  Reset
                </Button>
                {failed?.scope.kind === "session" ? (
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={busy || !!asking}
                    onClick={() => void retry(failed)}
                  >
                    Try to delete again
                  </Button>
                ) : (
                  <Button
                    variant="destructive"
                    size="sm"
                    data-opens={`delete-${item.sessionId}`}
                    disabled={busy || !!asking || !isFree}
                    onClick={() => void askToDelete(item)}
                  >
                    Delete
                  </Button>
                )}
              </div>
            )}
          </article>
        );
      })}
      {hasMore && (
        <Button
          variant="outline"
          disabled={busy || !!asking}
          onClick={() => setPages((count) => count + 1)}
        >
          Show more
        </Button>
      )}
      {status?.hasSessions && (
        <footer>
          {asking && !asking.item ? (
            answers(asking)
          ) : (
            <>
              {!canRetryAll && blockers[0] && <p>{BLOCKERS[blockers[0]]}</p>}
              <Button
                variant="destructive"
                data-opens={`delete-${ALL}`}
                disabled={busy || !!asking || !(status.deleteAllEligible || canRetryAll)}
                onClick={() => void (canRetryAll ? retry(allRetry) : askToDelete())}
              >
                {canRetryAll ? "Try to delete everything again" : `Delete ${everythingOf(api)}`}
              </Button>
            </>
          )}
        </footer>
      )}
    </aside>
  );
}

/** Shows the section while `data-panel` on the root is "history", as Settings leads there. */
export function mountHistoryPanel(api: HistoryApi, className: string) {
  const shell = document.documentElement;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  function onBack() {
    shell.dataset.panel = "settings";
    document.dispatchEvent(new CustomEvent("overseer-panel-change", { detail: "settings" }));
  }
  const sync = () =>
    root.render(
      shell.dataset.panel === "history" && (
        <HistoryPanel api={api} className={className} onBack={onBack} />
      ),
    );
  new MutationObserver(sync).observe(shell, { attributes: true, attributeFilter: ["data-panel"] });
  sync();
}
