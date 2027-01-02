import {
  pictureChangeSchema,
  pictureDefaults,
  type PictureChange,
  type PictureProvider,
  type PictureSettings,
} from "@overseer/protocol";
import { join } from "node:path";
import { atomicWriteFile0600 } from "./private-file.ts";

const stored = pictureChangeSchema.extend(pictureDefaults.shape);

/** Like the daemon's other provider credentials, kept beside the ledger, outside the session history. */
export class PictureSettingsStore {
  #tail = Promise.resolve();
  #path: string;
  #shared: string;
  constructor(directory: string, openAI: string) {
    this.#path = join(directory, "pictures.json");
    this.#shared = openAI;
  }

  async #read() {
    try {
      return stored.parse(await Bun.file(this.#path).json());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return stored.parse({
          create: "openai",
          edit: "openai",
          revision: 0,
          quality: "auto",
          openaiSize: "auto",
          googleSize: "auto",
        });
      throw new Error("Could not read the picture settings.", { cause: error });
    }
  }

  async settings(): Promise<PictureSettings> {
    const { openaiKey, googleKey, ...defaults } = await this.#read();
    return { ...defaults, openai: openaiKey ? "custom" : "shared", google: !!googleKey };
  }

  async resolve(operation: "create" | "edit", override?: PictureProvider) {
    const settings = await this.#read();
    const provider = override ?? settings[operation];
    const key = provider === "google" ? settings.googleKey : (settings.openaiKey ?? this.#shared);
    if (!key) throw new Error("Add the Google Gemini API key in Settings → Pictures.");
    return {
      provider,
      key,
      quality: settings.quality,
      size: provider === "google" ? settings.googleSize : settings.openaiSize,
    };
  }

  change(change: PictureChange) {
    const next = this.#tail.then(async () => {
      const current = await this.#read();
      if (change.revision !== current.revision)
        throw new Error("Picture settings changed. Reload them before saving.");
      const record = { ...current, ...change, revision: current.revision + 1 };
      await atomicWriteFile0600(this.#path, JSON.stringify(record));
      return this.settings();
    });
    this.#tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }
}
