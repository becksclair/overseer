import {
  voicePreviewSchema,
  type VoicePreview,
  type VoicePreviewRequest,
} from "@overseer/protocol";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { voiceClip, type VoiceClip } from "./voice-clips.ts";

type RequestSample = (input: VoicePreviewRequest) => Promise<unknown>;
type Storage = {
  read(key: string): Promise<unknown>;
  write(key: string, value: VoicePreview): Promise<void>;
};

const keyFor = ({ provider, personaId, voice }: VoicePreviewRequest) =>
  JSON.stringify([1, provider, personaId, voice]);

function localSamples(): Storage {
  let connection: Promise<IDBDatabase> | undefined;
  const open = () =>
    (connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("overseer-voice-previews", 1);
      request.addEventListener("upgradeneeded", () => request.result.createObjectStore("samples"));
      request.addEventListener("success", () => {
        const db = request.result;
        const release = () => {
          connection = undefined;
          db.close();
        };
        db.addEventListener("close", release);
        db.addEventListener("versionchange", release);
        resolve(db);
      });
      request.addEventListener("error", () => {
        connection = undefined;
        reject(request.error);
      });
    }));
  return {
    async read(key) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const request = db.transaction("samples").objectStore("samples").get(key);
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
    },
    async write(key, value) {
      const db = await open();
      return new Promise<void>((resolve, reject) => {
        const transaction = db.transaction("samples", "readwrite");
        transaction.addEventListener("complete", () => resolve());
        transaction.addEventListener("abort", () => reject(transaction.error));
        transaction.objectStore("samples").put(value, key);
      });
    },
  };
}

export class VoicePreviews {
  readonly #request: RequestSample;
  readonly #storage: Storage;
  readonly #clips = new Map<string, VoiceClip>();
  readonly #reads = new Map<string, Promise<VoiceClip | undefined>>();
  readonly #pending = new Map<string, Promise<VoiceClip>>();
  readonly #listeners = new Set<() => void>();

  constructor(request: RequestSample, storage = localSamples()) {
    this.#request = request;
    this.#storage = storage;
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  get(input: VoicePreviewRequest) {
    return this.#clips.get(keyFor(input));
  }

  #remember(key: string, value: VoicePreview) {
    if (keyFor(value) !== key || !value.levels.some(Boolean))
      throw new Error("Invalid preview for this voice");
    const bytes = Uint8Array.from(atob(value.audioBase64), (char) => char.charCodeAt(0));
    const clip = {
      id: value.voice,
      provider: value.provider,
      seconds: value.seconds,
      levels: value.levels,
      source: URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" })),
    };
    this.#clips.set(key, clip);
    for (const listener of this.#listeners) listener();
    return clip;
  }

  restore(input: VoicePreviewRequest) {
    const key = keyFor(input);
    const ready = this.#clips.get(key);
    if (ready) return Promise.resolve(ready);
    let read = this.#reads.get(key);
    if (!read) {
      read = this.#storage
        .read(key)
        .then((value) =>
          value == null ? undefined : this.#remember(key, voicePreviewSchema.parse(value)),
        )
        .catch(() => undefined)
        .finally(() => this.#reads.delete(key));
      this.#reads.set(key, read);
    }
    return read;
  }

  load(input: VoicePreviewRequest) {
    const key = keyFor(input);
    let pending = this.#pending.get(key);
    if (!pending) {
      pending = this.restore(input)
        .then(async (restored) => {
          if (restored) return restored;
          const sample = voicePreviewSchema.parse(await this.#request(input));
          const clip = this.#remember(key, sample);
          await this.#storage.write(key, sample).catch(() => {});
          return clip;
        })
        .finally(() => this.#pending.delete(key));
      this.#pending.set(key, pending);
    }
    return pending;
  }
}

let library: VoicePreviews | undefined;

export function configureVoicePreview(request: RequestSample) {
  library = new VoicePreviews(request);
}

const noSubscription = () => () => {};

export function useVoicePreview(provider: string, personaId: string | undefined, voice: string) {
  const bundled = voiceClip(provider, voice);
  const previews = library;
  const input = useMemo<VoicePreviewRequest | undefined>(
    () =>
      !bundled && provider === "openai" && personaId && voice
        ? { provider, personaId, voice }
        : undefined,
    [bundled, provider, personaId, voice],
  );
  const current = () => bundled ?? (input && previews?.get(input));
  const clip = useSyncExternalStore(previews?.subscribe ?? noSubscription, current, current);
  useEffect(() => {
    if (previews && input) void previews.restore(input);
  }, [input, previews]);
  return { clip, load: previews && input ? () => previews.load(input) : undefined };
}
