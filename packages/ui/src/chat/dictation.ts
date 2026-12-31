export type Piece = { file: number; data: Blob; seconds: number };
type State = "idle" | "opening" | "recording" | "transcribing" | "failed" | "unavailable";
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
  const change = (next: State) => {
    state = next;
    options.changed();
  };
  function reset() {
    take.abort();
    stop = undefined;
    pieces = [];
    options.clear();
    send = false;
    take = new AbortController();
    change("idle");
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
        if (!text.trim()) throw new Error("No transcript");
        words.push(text.trim());
      }
      if (!words.length) return change("unavailable");
      options.deliver(words.join(" "), send);
      reset();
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
  return {
    get state() {
      return state;
    },
    restore(saved: Piece[]) {
      if (state !== "idle" || !saved.length) return;
      pieces = saved;
      change("failed");
    },
    async start() {
      if (state !== "idle" && state !== "unavailable") return;
      const { signal } = take;
      change("opening");
      try {
        const end = await options.record(
          (piece) => {
            if (signal.aborted) return;
            pieces.push(piece);
            options.save(piece);
          },
          () => void finish(false),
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
      change("transcribing");
      await transcribe();
    },
    cancel: reset,
  };
}
