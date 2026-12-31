export type Piece = { file: number; data: Blob; seconds: number };
type State =
  | "idle"
  | "opening"
  | "recording"
  | "transcribing"
  | "failed"
  | "unavailable"
  | "stopped"
  | "silent";
type Stop = () => Promise<void>;
type Options = {
  record(
    append: (piece: Piece) => void,
    interrupted: () => void,
    signal: AbortSignal,
  ): Promise<Stop>;
  save(piece: Piece): void;
  clear(): void;
  transcribe(audio: Blob, seconds: number): Promise<string>;
  deliver(text: string, send: boolean): void;
  changed(): void;
  recording(active: boolean): void;
};

export function insertDictation(draft: string, at: number, words: string) {
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const left = before && !/[\s¿¡([{“]$/u.test(before) ? " " : "";
  const right = after && !/^[\s.,;:!?)}\]”]/u.test(after) ? " " : "";
  const start = before + left + words.trim();
  return { text: start + right + after, caret: start.length };
}

export function createDictation(options: Options) {
  let state: State = "idle";
  let take = new AbortController();
  let stop: Stop | undefined;
  let pieces: Piece[] = [];
  let send = false;
  let interrupted = false;
  const change = (next: State) => {
    if ((state === "recording") !== (next === "recording")) options.recording(next === "recording");
    state = next;
    options.changed();
  };
  function reset(next: State = "idle") {
    take.abort();
    stop = undefined;
    pieces = [];
    options.clear();
    send = false;
    take = new AbortController();
    interrupted = false;
    change(next);
  }
  async function transcribe() {
    const { signal } = take;
    try {
      const words: string[] = [];
      const files: Piece[][] = [];
      for (const piece of pieces) (files[piece.file] ??= []).push(piece);
      for (const file of files) {
        const audio = new Blob(
          file.map((piece) => piece.data),
          { type: file[0]!.data.type },
        );
        const text = await options.transcribe(audio, file.at(-1)!.seconds);
        if (signal.aborted) return;
        if (text.trim()) words.push(text.trim());
      }
      if (!words.length) return reset("silent");
      options.deliver(words.join(" "), send);
      reset(interrupted ? "stopped" : "idle");
    } catch {
      if (!signal.aborted) change("failed");
    }
  }
  async function finish(submit: boolean) {
    if (state !== "recording") return;
    const { signal } = take;
    send = submit;
    change("transcribing");
    await stop!();
    if (!signal.aborted) await transcribe();
  }
  async function interrupt() {
    if (state === "opening") reset();
    if (state !== "recording") return;
    interrupted = true;
    await finish(false);
  }
  function handlesSubmit() {
    return state === "opening" || state === "recording" || state === "transcribing";
  }
  return {
    interrupt,
    handlesSubmit,
    get state() {
      return state;
    },
    restore(saved: Piece[]) {
      if (state !== "idle" || !saved.length) return;
      pieces = saved;
      change("failed");
    },
    async start() {
      if (handlesSubmit() || state === "failed") return;
      const { signal } = take;
      change("opening");
      try {
        const end = await options.record(
          (piece) => {
            if (signal.aborted) return;
            pieces.push(piece);
            options.save(piece);
          },
          () => void interrupt(),
          signal,
        );
        if (signal.aborted) return;
        stop = end;
        change("recording");
      } catch {
        if (!signal.aborted) change("unavailable");
      }
    },
    finish,
    async retry() {
      if (state !== "failed") return;
      send = false;
      change("transcribing");
      await transcribe();
    },
    cancel: reset,
  };
}
