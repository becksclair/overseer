import type { VoiceLocale } from "@overseer/protocol";
import { cardTexts } from "../card-texts.ts";
import { transact } from "./device-storage.ts";
import { createDictation, insertDictation, type Piece } from "./dictation.ts";
import { recordDictation } from "./record-dictation.ts";

const range = (id: string) => IDBKeyRange.bound([id, 0], [id, Infinity]);

export function mountDictation(options: {
  input: HTMLTextAreaElement;
  send: HTMLButtonElement;
  language(): VoiceLocale | undefined;
  microphone(): Promise<MediaStream>;
  mobile: boolean;
  activity(recording: boolean, holdsUpdate: boolean): void;
  upload(audio: Blob, seconds: number): Promise<unknown>;
  update(): void;
  open(): void;
}) {
  const { input, send } = options;
  const form = input.form!;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "dictate";
  button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">
    <g><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/></g>
    <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/>
  </svg>`;
  send.before(button);
  const pill = document.createElement("div");
  pill.className = "dictation";
  pill.hidden = true;
  pill.innerHTML = `<span role="status"></span><canvas class="halo-wave" aria-hidden="true" width="400" height="72"></canvas>
    <button type="button" class="retry"></button>
    <button type="button" class="discard"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 6 12 12M6 18 18 6"/></svg></button>`;
  form.append(pill);
  const canvas = pill.querySelector("canvas")!;
  const status = pill.querySelector("span")!;
  const retry = pill.querySelector<HTMLButtonElement>(".retry")!;
  const discard = pill.querySelector<HTMLButtonElement>(".discard")!;
  // The pill sits outside the border. Include its changing height in the transcript's bottom inset.
  const layout = form.closest<HTMLElement>(".chat-drawer")!;
  new ResizeObserver(() => {
    layout.style.setProperty(
      "--dictation-height",
      pill.hidden ? "0px" : `${pill.offsetHeight + 8}px`,
    );
  }).observe(pill);

  let owner: string | undefined;
  let index = 0;
  let blocked = true;
  let loading = false;
  const control = createDictation({
    activity: options.activity,
    record: async (append, interrupted, signal) =>
      recordDictation(
        await options.microphone(),
        canvas,
        append,
        interrupted,
        signal,
        options.mobile,
      ),
    save(piece) {
      const key = [owner!, index++];
      void transact("dictation", "readwrite", (store) => store.put(piece, key)).catch(() => {});
    },
    clear() {
      const id = owner;
      index = 0;
      if (id)
        void transact("dictation", "readwrite", (store) => store.delete(range(id))).catch(() => {});
    },
    async transcribe(audio, seconds) {
      const result = await options.upload(audio, seconds);
      if (
        !result ||
        typeof result !== "object" ||
        !("text" in result) ||
        typeof result.text !== "string"
      )
        throw new Error("Missing transcript");
      return result.text;
    },
    deliver(words, submit) {
      const { text, caret } = insertDictation(input.value, input.selectionEnd, words);
      input.value = text;
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      if (submit)
        queueMicrotask(() => {
          if (!send.disabled) form.requestSubmit();
        });
      else if (!document.hidden && !blocked) input.focus({ preventScroll: true });
    },
    changed: options.update,
  });
  // Electron also hides a window that another window completely covers.
  if (options.mobile)
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && control.state === "recording") void control.interrupt();
    });
  window.addEventListener("pagehide", () => void control.interrupt());
  for (const item of [button, retry, discard])
    item.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    if (control.state === "recording") void control.finish(false);
    else {
      options.open();
      void control.start();
    }
  });
  retry.addEventListener("click", () => void control.retry());
  discard.addEventListener("click", () => {
    control.cancel();
    button.focus({ preventScroll: true });
  });
  form.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !pill.hidden) {
      event.preventDefault();
      event.stopPropagation();
      discard.click();
    }
  });
  return {
    interrupt: control.interrupt,
    holdsUpdate: control.handlesSubmit,
    async restore(id: string) {
      if (owner === id) return;
      owner = id;
      loading = true;
      try {
        const saved: Piece[] = await transact("dictation", "readonly", (store) =>
          store.getAll(range(id)),
        );
        if (owner === id) control.restore(saved);
      } catch {
        // Recording and retry still work in memory when the device store is unavailable.
      } finally {
        if (owner === id) {
          loading = false;
          options.update();
        }
      }
    },
    forget() {
      control.cancel();
      owner = undefined;
    },
    submit() {
      if (!control.handlesSubmit()) return false;
      void control.finish(true);
      return true;
    },
    update(inCall: boolean) {
      blocked = inCall;
      if (inCall && (control.state === "recording" || control.state === "opening"))
        void control.interrupt();
      const { state } = control;
      const { composer, chat, voiceNote } = cardTexts(options.language());
      const recording = state === "recording";
      button.hidden = inCall;
      button.disabled =
        !owner ||
        loading ||
        inCall ||
        state === "failed" ||
        (control.handlesSubmit() && !recording);
      button.title = button.ariaLabel = recording ? composer.stopDictation : composer.dictate;
      button.toggleAttribute("data-recording", recording);
      pill.hidden = state === "idle";
      canvas.hidden = !recording;
      status.classList.toggle("dictation-recording", recording);
      status.textContent = {
        idle: "",
        recording: composer.recording,
        opening: composer.openingMic,
        transcribing: voiceNote.transcribing,
        failed: composer.audioSaved,
        unavailable: composer.noMic,
        stopped: composer.recordingStopped,
        silent: composer.nothingHeard,
      }[state];
      retry.hidden = state !== "failed";
      retry.textContent = chat.retry;
      discard.ariaLabel =
        control.handlesSubmit() || state === "failed" ? composer.cancelDictation : chat.dismiss;
      return {
        recording,
        busy: control.handlesSubmit() && !recording,
      };
    },
  };
}
