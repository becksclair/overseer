import { pictureDefaults, pictureProvider, type DisplayAsset } from "@overseer/protocol";
import { dirname, join } from "node:path";
import { readdir, readFile, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { z } from "zod";
import create from "../plugins/picture-studio/skills/create/SKILL.md" with { type: "text" };
import retouch from "../plugins/picture-studio/skills/retouch/SKILL.md" with { type: "text" };
import batches from "../plugins/picture-studio/skills/batches/SKILL.md" with { type: "text" };
import modelGuide from "../plugins/picture-studio/skills/models/SKILL.md" with { type: "text" };
import type { AttachmentStore } from "./attachments.ts";
import { isHeic, heicPixels } from "./heic.ts";
import { isPhoneFile, type PhoneFiles } from "./phone-files.ts";
import { pictureFile, picturePath, pictureAsset, picturePreview } from "./picture-files.ts";
import { sharedFace } from "./paired-owner-profile.ts";
import { locateOwner } from "./picture-faces.ts";
import { corrections, rectangle, upright } from "./picture-pixels.ts";
import { pictureModels, renderOptions } from "./picture-provider.ts";
import type { makePicture, PictureInput } from "./picture-render.ts";
import type { PictureSettingsStore } from "./picture-settings.ts";
import { atomicWriteFile0600 } from "./private-file.ts";
import { readOriginal, uploadReference } from "./worker-files.ts";

const guides = { create, retouch, batches, models: modelGuide };
const fileReference = z
  .string()
  .trim()
  .min(1)
  .describe(
    "overseer-file: or phone-file: reference, absolute or ~/ path, or a connected app's download URL.",
  );
const common = {
  ...renderOptions,
  provider: pictureProvider
    .optional()
    .describe("For this request only. Omit for the saved provider."),
  references: z
    .array(fileReference)
    .optional()
    .describe("Style, subject or composition references, in prompt order."),
};
const creation = z.strictObject({
  ...common,
  prompt: z.string().trim().min(1),
  variants: z.int().positive().optional(),
});
const editing = z
  .strictObject({
    ...common,
    files: z.array(fileReference).min(1),
    save_to_gallery: z
      .boolean()
      .optional()
      .describe(
        "Only when the owner asks to save. Save each finished copy as well as showing it in chat.",
      ),
    phone: z
      .string()
      .optional()
      .describe("Destination phone name from find_phone_files when saving."),
    prompt: z.string().trim().min(1).optional().describe("Omit for local corrections only."),
    adjustments: corrections.optional(),
    local_mask_only: z
      .boolean()
      .optional()
      .describe(
        "Send the intact context crop without a provider mask or outline. Still blend only the selected region.",
      ),
    mask: z
      .union([
        fileReference,
        rectangle,
        z.strictObject({ faces: z.union([z.literal("all"), z.array(z.int().positive()).min(1)]) }),
      ])
      .optional()
      .describe(
        'White on black, transparent on opaque, a rectangle after corrections, or {faces: "all"} or {faces: [1,3]} counting from left. Each selected face gets a separate model edit.',
      ),
  })
  .refine(
    (v) => v.prompt || (v.adjustments && !v.mask && !v.references?.length),
    "Give a prompt for model changes or adjustments alone for a local correction.",
  );
const settings = z.strictObject({
  defaults: pictureDefaults.partial().optional(),
  guide: z.enum(["create", "retouch", "batches", "models"]).optional(),
  job: z.uuid().optional(),
  identify_owner: fileReference
    .optional()
    .describe(
      "Find the owner in this portrait using the shared camera profile. Returns a face number from the left or null.",
    ),
  recent: z
    .boolean()
    .optional()
    .describe("List earlier picture jobs in this conversation, newest first."),
  save_to_gallery: z
    .union([z.literal("all"), z.array(z.int().positive()).min(1)])
    .optional()
    .describe(
      "With a finished job, save all successful copies or these picture numbers. Only when the owner asks.",
    ),
  phone: z.string().optional().describe("Destination phone name when saving."),
  stop: z.boolean().optional(),
  open: z
    .array(z.int().positive())
    .optional()
    .describe("With job, inspect these output pictures by number, starting at 1."),
});
export const pictureTools = [
  {
    name: "create_picture",
    description:
      "Generate a picture, illustration, wallpaper, poster or logo in the background. Results appear in chat. See picture_settings for model and creation guides and job status.",
    validateRawArguments: true,
    inputSchema: creation,
  },
  {
    name: "edit_pictures",
    description:
      "Edit photos in the background. For portrait retouching read picture_settings with guide retouch first, including the saved retouchStyle. For today's photos find camera originals by folder and capture time in the owner's time zone with find_phone_files. Show every copy in chat. Save only if asked, using save_to_gallery. Otherwise mention they are unsaved and offer all or selected numbers. On calls keep talking while the job runs. Without a mask a model redraws the whole picture and can change faces or reduce resolution. Choose a face mask to retouch people. Use references for compositing. See picture_settings guides for portraits and batches.",
    validateRawArguments: true,
    inputSchema: editing,
  },
  {
    name: "picture_settings",
    description:
      "Read or change defaults including retouchStyle. Read model IDs, a Picture Studio guide or a job's progress and overseer-file: results. Set defaults only for lasting changes. Use recent to recover a job. With job, open shows numbered pictures. When asked to save, save_to_gallery takes all or selected numbers and handles large groups. stop with job cancels remaining work.",
    validateRawArguments: true,
    inputSchema: settings,
  },
] as const;

type Scope = { sessionId: string; taskId: string; generation: number; retryOf?: string };
type Done = Awaited<ReturnType<typeof makePicture>>;
type Gallery = { saved: boolean | "unknown"; phone?: string; file?: string; why?: string };
type Result = { number: number; source?: string } & (
  | { error: string }
  | (Done & { file: string; name: string; gallery?: Gallery })
);
export type PictureReport = {
  sessionId: string;
  retryOf?: string;
  job: string;
  results: Result[];
  prompt?: string;
  saveToGallery?: boolean;
};
type Job = Scope & {
  id: string;
  request: z.infer<typeof creation> | z.infer<typeof editing>;
  total: number;
  results: Result[];
  pending: number[];
  createdAt?: string;
  notify?: boolean;
  stopped?: boolean;
};
type Run = (input: PictureInput, signal: AbortSignal) => Promise<Done>;

export function renderOffThread(input: PictureInput, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(
    import.meta.url.startsWith("file:///$bunfs/")
      ? "./apps/control/src/picture-worker.ts"
      : new URL("./picture-worker.ts", import.meta.url),
  );
  const result = Promise.withResolvers<Done>();
  const stop = () => result.reject(new Error("Picture cancelled."));
  signal.addEventListener("abort", stop, { once: true });
  worker.addEventListener("error", () => result.reject(new Error("The picture worker stopped.")));
  worker.addEventListener("message", ({ data }) =>
    data.error ? result.reject(new Error(data.error)) : result.resolve(data),
  );
  worker.postMessage(input, []);
  return result.promise.finally(() => {
    signal.removeEventListener("abort", stop);
    worker.terminate();
  });
}

export class PictureStudio {
  // A 50 MP edit holds several RGBA frames. Share one slot across jobs for such originals.
  #large = Promise.resolve();
  #running = new Map<string, AbortController>();
  #closing = false;
  #jobs: string;
  constructor(
    private options: {
      store: PictureSettingsStore;
      attachments: Pick<AttachmentStore, "root" | "submitted"> &
        Partial<Pick<AttachmentStore, "sharesPictures">>;
      ledger: string;
      phone?: Pick<PhoneFiles, "saveForWatch"> & Partial<Pick<PhoneFiles, "save">>;
      models: string[];
      current: (scope: Scope) => boolean;
      publish: (scope: Scope, text: string, asset?: DisplayAsset) => void;
      onError?: (error: unknown) => void;
      completed?: (report: PictureReport) => void;
      run?: Run;
    },
  ) {
    this.#jobs = join(options.attachments.root, "picture-jobs");
  }

  async #reserve(source: Buffer) {
    let pixels;
    if (isHeic(source)) pixels = heicPixels(source);
    else {
      const { width, height } = await new Bun.Image(source).metadata();
      pixels = width * height;
    }
    if (pixels && pixels <= 24_000_000) return;
    const previous = this.#large;
    const next = Promise.withResolvers<void>();
    this.#large = next.promise;
    await previous;
    return next.resolve;
  }

  #path(id: string) {
    return join(this.#jobs, id + ".json");
  }
  async #save(job: Job) {
    await atomicWriteFile0600(this.#path(job.id), JSON.stringify(job));
  }

  #visible(viewer: string, job: Job) {
    return (
      job.sessionId === viewer || this.options.attachments.sharesPictures?.(viewer, job.sessionId)
    );
  }

  async #gallery(job: Job, items: Result[], phone?: string, signal?: AbortSignal) {
    const device = this.options.phone;
    const ready = items.filter((item) => "file" in item);
    // The phone handles ten at a time. Release each group before reading the next.
    for (let i = 0; i < ready.length; i += 10) {
      const group = ready.slice(i, i + 10);
      const files = [];
      const pending = [];
      for (const item of group) {
        try {
          const file = await pictureFile(
            this.options.attachments.root,
            job.sessionId,
            "picture-" + job.id + "-" + item.number,
            true,
          );
          if (!file) throw new Error("Missing gallery copy.");
          files.push({ name: file.filename, mime: file.mime, bytes: file.bytes });
          pending.push(item);
        } catch (error) {
          item.gallery = {
            saved: false,
            why: error instanceof Error ? error.message : "Missing copy.",
          };
        }
      }
      if (!pending.length) continue;
      try {
        if (!device?.save) throw new Error("No phone connected.");
        const receipt = await device.save(files, { to: "gallery", phone }, job.sessionId, signal);
        pending.forEach((item, index) => {
          const result = receipt.files[index]!;
          item.gallery =
            "file" in result
              ? { saved: true, phone: receipt.phone, file: result.file }
              : { saved: result.saved, why: result.why };
        });
      } catch (error) {
        for (const item of pending)
          item.gallery = {
            saved: "unknown",
            why: error instanceof Error ? error.message : "The phone did not confirm the save.",
          };
      }
    }
  }

  async invoke(scope: Scope, name: string, args: unknown) {
    const { store } = this.options;
    if (name === "picture_settings") {
      const { defaults, guide, job, stop, open, recent, save_to_gallery, phone, identify_owner } =
        settings.parse(args);
      if (identify_owner) {
        const profile = await sharedFace(dirname(this.options.ledger));
        if (!profile) return { owner: null, reason: "No shared camera profile." };
        const { bytes } = await this.#read(
          scope.sessionId,
          identify_owner,
          new AbortController().signal,
        );
        return locateOwner(await upright(bytes), this.options.models, profile.profile.vector);
      }
      if (save_to_gallery && !job) throw new Error("Choose a job to save. Use recent to find it.");
      const current = await store.settings();
      if (job) {
        const saved: Job = await Bun.file(this.#path(job)).json();
        if (!this.#visible(scope.sessionId, saved))
          throw new Error("No such job in this conversation.");
        if (stop) this.#running.get(job)?.abort();
        if (save_to_gallery) {
          if (this.#running.has(job))
            throw new Error("Still editing. Save after the job finishes.");
          const requested =
            save_to_gallery === "all"
              ? saved.results
              : [...new Set(save_to_gallery)].map((number) => {
                  const item = saved.results.find((r) => r.number === number);
                  if (!item) throw new Error("No result for picture " + number);
                  return item;
                });
          await this.#gallery(saved, requested, phone);
          await this.#save(saved);
        }
        const images =
          open &&
          (await Promise.all(
            open.map(async (number) => {
              const item = saved.results.find((r) => r.number === number);
              if (!item || !("file" in item))
                throw new Error("No picture saved for item " + number);
              const path = picturePath(
                this.options.attachments.root,
                saved.sessionId,
                "picture-" + job + "-" + number,
              )!;
              return picturePreview(path);
            }),
          ));
        return {
          ...(images && { images }),
          total: saved.total,
          results: saved.results,
          stopped: stop || saved.stopped,
          running: this.#running.has(job),
        };
      }
      if (recent) {
        const jobs = [];
        for (const filename of await this.#jobFiles()) {
          const saved: Job = await Bun.file(join(this.#jobs, filename)).json();
          if (this.#visible(scope.sessionId, saved))
            jobs.push({
              job: saved.id,
              at: saved.createdAt,
              total: saved.total,
              prompt: saved.request.prompt,
              first: saved.results[0]?.source,
            });
        }
        return { jobs: jobs.toSorted((a, b) => (b.at ?? "").localeCompare(a.at ?? "")) };
      }
      return {
        settings: defaults
          ? await store.change({ ...defaults, revision: current.revision })
          : current,
        models: pictureModels,
        guide: guide && guides[guide],
      };
    }
    const request = name === "create_picture" ? creation.parse(args) : editing.parse(args);
    const operation = "files" in request ? "edit" : "create";
    if (request.prompt) {
      const chosen = await store.resolve(operation, request.provider);
      request.provider = chosen.provider;
      request.model ??= pictureModels[chosen.provider];
      request.quality ??= chosen.quality;
      if (operation === "create" && !(request.aspect_ratio && chosen.provider === "openai"))
        request.size ??= chosen.size;
    }
    const total = "files" in request ? request.files.length : (request.variants ?? 1);
    const job: Job = {
      ...scope,
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      request,
      total,
      results: [],
      pending: [],
    };
    await this.#save(job);
    this.#start(job);
    return {
      job: job.id,
      total,
      provider: request.provider,
      model: request.model,
      status:
        "Started. Each result or failure will appear in chat. Use picture_settings with job for references.",
    };
  }

  async #jobFiles() {
    const files = await readdir(this.#jobs).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return files.filter((file) => file.endsWith(".json"));
  }
  async resume() {
    for (const file of await this.#jobFiles()) {
      const job: Job = await Bun.file(join(this.#jobs, file)).json();
      if (!job.stopped && (job.notify || job.results.length < job.total)) this.#start(job);
    }
  }

  close() {
    this.#closing = true;
    for (const controller of this.#running.values()) controller.abort();
  }

  #start(job: Job) {
    if (this.#closing || this.#running.has(job.id)) return;
    const controller = new AbortController();
    this.#running.set(job.id, controller);
    void this.#work(job, controller.signal)
      .catch((error) => this.options.onError?.(error))
      .finally(() => this.#running.delete(job.id));
  }

  async #read(session: string, named: string, signal: AbortSignal) {
    const { attachments, phone, ledger } = this.options;
    if (isPhoneFile(named) && phone) {
      const dir = await mkdtemp(join(tmpdir(), "picture-"));
      try {
        const path = join(dir, "original");
        const filename = await phone.saveForWatch(named, path, signal);
        return { name: filename || "Photo", bytes: await readFile(path) };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const result = await readOriginal(named, { ledger }, signal, (id) =>
      attachments.submitted(session, id, true, Number.MAX_SAFE_INTEGER),
    );
    return result;
  }

  async #work(job: Job, signal: AbortSignal) {
    const { store, attachments, models, current, publish, run = renderOffThread } = this.options;
    const { sessionId, request, total } = job;
    const read = (name: string) => this.#read(sessionId, name, signal);
    const bytes = async (name: string) => (await read(name)).bytes;
    let shared: Promise<{ references: Buffer[]; mask?: PictureInput["mask"] }> | undefined;
    const inputs = async () => {
      const mask = "mask" in request ? request.mask : undefined;
      return {
        references: await Promise.all((request.references ?? []).map(bytes)),
        mask: typeof mask === "string" ? await bytes(mask) : mask,
      };
    };
    // Persist each in-flight item before sending it. A faster lane must never overwrite
    // the receipt of a slower one, even when both answers arrive during the same write.
    let saved = Promise.resolve();
    const checkpoint = () => (saved = saved.then(() => this.#save(job)));
    const active = () => !this.#closing && !signal.aborted && current(job);
    const finished = new Set(job.results.map((result) => result.number));
    let next = 1;
    const lane = async () => {
      while (active() && next <= total) {
        const number = next++;
        if (finished.has(number)) continue;
        const id = "picture-" + job.id + "-" + number;
        const path = picturePath(attachments.root, sessionId, id)!;
        const source = "files" in request ? request.files[number - 1] : undefined;
        let release: (() => void) | undefined;
        let asset: DisplayAsset | undefined;
        const text = ["Picture " + number];
        try {
          let done: Done;
          if (job.pending.includes(number)) {
            const original = Bun.file((await pictureAsset(path)).path);
            if (!(await original.exists()))
              throw new Error(
                "Interrupted. The provider may have processed this picture. It was not retried.",
              );
            const { width, height } = await new Bun.Image(original).metadata();
            done = { width, height, notes: ["Recovered after restart. Checks incomplete."] };
          } else {
            const photo = source ? await read(source) : undefined;
            const { mask, references } = await (shared ??= inputs());
            const { key, provider } = request.prompt
              ? await store.resolve("files" in request ? "edit" : "create", request.provider)
              : { key: "", provider: "openai" as const };
            if (photo) release = await this.#reserve(photo.bytes);
            if (!active()) return;
            job.pending.push(number);
            await checkpoint();
            if (!active()) return;
            done = await run(
              {
                ...request,
                prompt: request.prompt ?? "",
                source: photo?.bytes,
                sourceName: photo?.name,
                references,
                mask,
                models,
                key,
                provider,
                path,
              },
              signal,
            );
          }
          const { filename, mime } = await pictureAsset(path);
          asset = { id, title: filename, kind: "image", mime };
          const { width, height, notes } = done;
          const item: Result = {
            number,
            source,
            width,
            height,
            notes,
            file: uploadReference(id),
            name: filename,
          };
          text.push(width + " × " + height, ...notes);
          if ("files" in request && request.save_to_gallery && active()) {
            await this.#gallery(job, [item], request.phone, signal);
            text.push(
              item.gallery?.saved === true
                ? "Saved to gallery"
                : "Gallery save unconfirmed: " + item.gallery?.why,
            );
          }
          job.results.push(item);
        } catch (error) {
          if (this.#closing) return;
          const message = error instanceof Error ? error.message : "Picture failed.";
          job.results.push({ number, source, error: message });
          text.push(message);
        } finally {
          release?.();
        }
        if (this.#closing) return;
        job.pending = job.pending.filter((n) => n !== number);
        job.results.sort((a, b) => a.number - b.number);
        if (job.results.length === total) job.notify = true;
        if (active())
          publish(job, job.results.length + " / " + total + " · " + text.join(" · "), asset);
        await checkpoint();
      }
    };
    await Promise.all(Array.from({ length: "files" in request ? Math.min(3, total) : 1 }, lane));
    if (this.#closing) return;
    if (!active()) job.stopped = true;
    else if (job.notify)
      this.options.completed?.({
        job: job.id,
        sessionId,
        retryOf: job.retryOf,
        prompt: request.prompt,
        saveToGallery: "files" in request && request.save_to_gallery === true,
        results: job.results,
      });
    job.notify = false;
    await checkpoint();
  }
}
