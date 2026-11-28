import { randomUUID } from "node:crypto";

export interface PlaceBookmark {
  id: string;
  sessionId: string;
  appName?: string;
  windowTitle?: string;
  t3ThreadId?: string;
  t3ThreadTitle?: string;
  decisionSummary: string;
  createdAt: string;
}

export interface PlaceBookmarkInput {
  sessionId: string;
  appName?: string;
  windowTitle?: string;
  t3ThreadId?: string;
  t3ThreadTitle?: string;
  decisionSummary: string;
}

function clean(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value
    .replace(/[\r\n\0]+/gu, " ")
    .trim()
    .slice(0, max);
  return trimmed || undefined;
}

export function formatPlaceRecall(bookmark: PlaceBookmark): string {
  const locationParts = [
    bookmark.appName
      ? bookmark.windowTitle
        ? `${bookmark.appName} (${bookmark.windowTitle})`
        : bookmark.appName
      : undefined,
    bookmark.t3ThreadTitle
      ? `T3 thread "${bookmark.t3ThreadTitle}"`
      : bookmark.t3ThreadId
        ? `T3 thread ${bookmark.t3ThreadId}`
        : undefined,
  ].filter(Boolean);
  const where = locationParts.length > 0 ? ` in ${locationParts.join(" and ")}` : "";
  return `You were working${where}: ${bookmark.decisionSummary}`;
}

/**
 * Lightweight text-only "Hold My Place" context bookmark store (zero raw pixels persisted).
 */
export class PlaceBookmarkStore {
  private readonly bySession = new Map<string, PlaceBookmark[]>();
  private readonly maxPerSession: number;
  private readonly now: () => number;

  constructor(options: { maxPerSession?: number; now?: () => number } = {}) {
    this.maxPerSession = Math.max(1, options.maxPerSession ?? 10);
    this.now = options.now ?? Date.now;
  }

  save(input: PlaceBookmarkInput): PlaceBookmark {
    const decisionSummary = clean(input.decisionSummary, 400);
    if (!decisionSummary) throw new Error("decisionSummary is required for a place bookmark");
    const bookmark: PlaceBookmark = {
      id: randomUUID(),
      sessionId: input.sessionId,
      ...(clean(input.appName, 160) ? { appName: clean(input.appName, 160) } : {}),
      ...(clean(input.windowTitle, 240) ? { windowTitle: clean(input.windowTitle, 240) } : {}),
      ...(clean(input.t3ThreadId, 200) ? { t3ThreadId: clean(input.t3ThreadId, 200) } : {}),
      ...(clean(input.t3ThreadTitle, 200)
        ? { t3ThreadTitle: clean(input.t3ThreadTitle, 200) }
        : {}),
      decisionSummary,
      createdAt: new Date(this.now()).toISOString(),
    };
    const list = this.bySession.get(input.sessionId) ?? [];
    list.push(bookmark);
    while (list.length > this.maxPerSession) list.shift();
    this.bySession.set(input.sessionId, list);
    return { ...bookmark };
  }

  latest(sessionId: string): PlaceBookmark | undefined {
    const list = this.bySession.get(sessionId);
    const entry = list && list.length > 0 ? list[list.length - 1] : undefined;
    return entry ? { ...entry } : undefined;
  }

  list(sessionId: string): PlaceBookmark[] {
    const out: PlaceBookmark[] = [];
    for (const entry of this.bySession.get(sessionId) ?? []) out.push({ ...entry });
    return out;
  }

  remove(sessionId: string, bookmarkId: string): boolean {
    const list = this.bySession.get(sessionId);
    if (!list) return false;
    const index = list.findIndex((b) => b.id === bookmarkId);
    if (index < 0) return false;
    list.splice(index, 1);
    if (list.length === 0) this.bySession.delete(sessionId);
    return true;
  }

  clear(sessionId: string): boolean {
    return this.bySession.delete(sessionId);
  }

  clearAll(): void {
    this.bySession.clear();
  }
}
