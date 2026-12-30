import { Download, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { RecordingApi } from "@overseer/protocol";
import type { AudioClip } from "./voice-clips.ts";
import { AudioPlayer, createClip } from "./whatsapp-audio.tsx";

const removed = new EventTarget();

export function CallRecording({ session, api }: { session: string; api: RecordingApi }) {
  const [clip, setClip] = useState<AudioClip & { file: Blob }>();
  const [note, setNote] = useState("");
  const [deleted, setDeleted] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (deleted) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    let url: string | undefined;
    const hide = () => setDeleted(true);
    removed.addEventListener(session, hide);
    const load = async () => {
      const parts: Uint8Array<ArrayBuffer>[] = [];
      let offset = 0;
      for (;;) {
        const part = await api.request({ kind: "read", session, offset });
        if (gone) return;
        if (part.status === "absent") return setNote("");
        if (part.status === "pending") {
          setNote("Fetching recording…");
          timer = setTimeout(start, 3000);
          return;
        }
        if (part.status !== "ready" || !part.data) throw new Error();
        setNote("Loading recording…");
        const bytes = Uint8Array.from(atob(part.data), (char) => char.charCodeAt(0));
        parts.push(bytes);
        offset += bytes.length;
        if (part.more) continue;
        const file = new Blob(parts, { type: "audio/mpeg" });
        const loaded = await createClip(new Uint8Array(await file.arrayBuffer()), 0, file);
        if (gone) return URL.revokeObjectURL(loaded.source);
        url = loaded.source;
        setClip({ ...loaded, file });
        setNote(part.incomplete ? "Part of this recording is missing." : "");
        return;
      }
    };
    const start = () =>
      void load().catch(() => {
        if (gone) return;
        setFailed(true);
        setNote("Couldn’t load recording.");
      });
    start();
    return () => {
      gone = true;
      clearTimeout(timer);
      removed.removeEventListener(session, hide);
      if (url) URL.revokeObjectURL(url);
    };
  }, [session, api, deleted]);

  async function save() {
    if (!clip || !api.save) return;
    try {
      await api.save(clip.file);
      setNote("Saved to Downloads.");
    } catch {
      setNote("Couldn’t save recording.");
    }
  }

  async function remove() {
    try {
      const result = await api.request({ kind: "delete", session });
      if (result.status !== "absent") throw new Error();
      removed.dispatchEvent(new Event(session));
    } catch {
      setNote("Couldn’t delete recording.");
    }
  }

  if (deleted || (!clip && !note)) return null;
  return (
    <div className="whatsapp-audio call-recording">
      {clip && (
        <AudioPlayer
          pausable
          label="call recording"
          onLoad={async () => clip}
          seconds={clip.seconds}
        />
      )}
      {clip &&
        (api.save ? (
          <button type="button" aria-label="Save recording" onClick={() => void save()}>
            <Download size={18} />
          </button>
        ) : (
          <a aria-label="Save recording" download="phone-call.mp3" href={clip.source}>
            <Download size={18} />
          </a>
        ))}
      {(clip || failed) && (
        <button type="button" aria-label="Delete recording" onClick={() => void remove()}>
          <Trash2 size={18} />
        </button>
      )}
      {note && (
        <span className="whatsapp-audio__note" role="status">
          {note}
        </span>
      )}
    </div>
  );
}

/** Recordings outlive their inbox entries. Only download the call the owner opens. */
export function RecordingHistory({ api }: { api: RecordingApi }) {
  const [open, setOpen] = useState(false);
  const [calls, setCalls] = useState<{ session: string; started: number }[]>([]);
  const [chosen, setChosen] = useState<string>();
  const [problem, setProblem] = useState(false);
  useEffect(() => {
    if (!open) return;
    let gone = false;
    const list = async () => {
      const rows = [];
      for (;;) {
        const result = await api.request({ kind: "list", offset: rows.length });
        if (gone) return;
        if (result.status !== "list") throw new Error();
        if (!result.calls.length) break;
        rows.push(...result.calls);
      }
      setCalls(rows);
    };
    setProblem(false);
    void list().catch(() => {
      if (!gone) setProblem(true);
    });
    return () => {
      gone = true;
    };
  }, [api, open]);
  useEffect(() => {
    if (!chosen) return;
    const clear = () => {
      setCalls((rows) => rows.filter((row) => row.session !== chosen));
      setChosen(undefined);
    };
    removed.addEventListener(chosen, clear);
    return () => removed.removeEventListener(chosen, clear);
  }, [chosen]);
  return (
    <details
      className="phone-inbox-drawer__history-section"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="phone-inbox-drawer__history-toggle">Call recordings</summary>
      {problem && <p>Couldn’t load recordings.</p>}
      {open && !problem && !calls.length && <p>No saved calls.</p>}
      {open &&
        calls.map(({ session, started }) => (
          <div key={session}>
            <button
              type="button"
              className="phone-inbox-drawer__history-toggle"
              aria-expanded={chosen === session}
              onClick={() => setChosen(chosen === session ? undefined : session)}
            >
              {new Date(started).toLocaleString()}
            </button>
            {chosen === session && <CallRecording session={session} api={api} />}
          </div>
        ))}
    </details>
  );
}
