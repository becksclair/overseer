import { pictureDefaults, pictureProvider, type DisplayAsset } from "@overseer/protocol";
import { join } from "node:path";
import { readdir, readFile, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { z } from "zod";
import create from "../plugins/picture-studio/skills/create/SKILL.md" with { type: "text" };
import retouch from "../plugins/picture-studio/skills/retouch/SKILL.md" with { type: "text" };
import batches from "../plugins/picture-studio/skills/batches/SKILL.md" with { type: "text" };
import modelGuide from "../plugins/picture-studio/skills/models/SKILL.md" with { type: "text" };
import type { AttachmentStore } from "./attachments.ts";
import { isPhoneFile, type PhoneFiles } from "./phone-files.ts";
import { picturePath } from "./picture-files.ts";
import { corrections, rectangle } from "./picture-pixels.ts";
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
    prompt: z.string().trim().min(1).optional().describe("Omit for local corrections only."),
    adjustments: corrections.optional(),
    mask: z
      .union([fileReference, rectangle])
      .optional()
      .describe("Edit white on black, transparent on opaque, or a rectangle, after corrections."),
  })
  .refine(
    (v) => v.prompt || (v.adjustments && !v.mask && !v.references?.length),
    "Give a prompt for model changes or adjustments alone for a local correction.",
  );
const settings = z.strictObject({
  defaults: pictureDefaults.partial().optional(),
  guide: z.enum(["create", "retouch", "batches", "models"]).optional(),
  job: z.uuid().optional(),
  stop: z.boolean().optional(),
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
      "Edit or retouch photos in the background. One independent copy per file, shown in chat. Use references for compositing several images into one. See picture_settings guides for portraits and batches.",
    validateRawArguments: true,
    inputSchema: editing,
  },
  {
    name: "picture_settings",
    description:
      "Read picture defaults, model IDs, a Picture Studio guide or a job's progress and overseer-file: results. Set defaults only for lasting changes. stop with job cancels remaining work.",
    validateRawArguments: true,
    inputSchema: settings,
  },
] as const;

type Scope = { sessionId: string; taskId: string; generation: number };
type Done = Awaited<ReturnType<typeof makePicture>>;
type Result = { error: string } | (Done & { file: string });
type Job = Scope & {
  id: string;
  request: z.infer<typeof creation> | z.infer<typeof editing>;
  total: number;
  results: Result[];
  pending?: boolean;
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
  #running = new Map<string, AbortController>();
  #closing = false;
  #jobs: string;
  constructor(
    private options: {
      store: PictureSettingsStore;
      attachments: Pick<AttachmentStore, "root" | "submitted">;
      ledger: string;
      phone?: Pick<PhoneFiles, "saveForWatch">;
      models: string[];
      current: (scope: Scope) => boolean;
      publish: (scope: Scope, text: string, asset?: DisplayAsset) => void;
      onError?: (error: unknown) => void;
      run?: Run;
    },
  ) {
    this.#jobs = join(options.attachments.root, "picture-jobs");
  }
  #path(id: string) {
    return join(this.#jobs, id + ".json");
  }
  async #save(job: Job) {
    await atomicWriteFile0600(this.#path(job.id), JSON.stringify(job));
  }

  async invoke(scope: Scope, name: string, args: unknown) {
    const { store } = this.options;
    if (name === "picture_settings") {
      const { defaults, guide, job, stop } = settings.parse(args);
      const current = await store.settings();
      if (job) {
        const saved: Job = await Bun.file(this.#path(job)).json();
        if (saved.sessionId !== scope.sessionId)
          throw new Error("No such job in this conversation.");
        if (stop) this.#running.get(job)?.abort();
        return {
          total: saved.total,
          results: saved.results,
          stopped: stop || saved.stopped,
          running: this.#running.has(job),
        };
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
      request.size ??= request.aspect_ratio && chosen.provider === "openai" ? "auto" : chosen.size;
    }
    const total = "files" in request ? request.files.length : (request.variants ?? 1);
    const job: Job = { ...scope, id: crypto.randomUUID(), request, total, results: [] };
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

  async resume() {
    const files = await readdir(this.#jobs).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of files)
      if (file.endsWith(".json")) {
        const job: Job = await Bun.file(join(this.#jobs, file)).json();
        if (!job.stopped && job.results.length < job.total) this.#start(job);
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
        await phone.saveForWatch(named, path, signal);
        return await readFile(path);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const result = await readOriginal(named, { ledger }, signal, (id) =>
      attachments.submitted(session, id, true, Number.MAX_SAFE_INTEGER),
    );
    return result.bytes;
  }

  async #work(job: Job, signal: AbortSignal) {
    const { store, attachments, models, current, publish, run = renderOffThread } = this.options;
    const { sessionId, request, total } = job;
    const read = (name: string) => this.#read(sessionId, name, signal);
    let references: Buffer[] | undefined;
    let mask: PictureInput["mask"];
    while (!this.#closing && job.results.length < total && current(job) && !signal.aborted) {
      const i = job.results.length;
      const id = "picture-" + job.id + "-" + (i + 1);
      const path = picturePath(attachments.root, sessionId, id)!;
      let asset: DisplayAsset | undefined;
      const text = [i + 1 + " / " + total];
      try {
        let done: Done;
        if (job.pending) {
          // A paid request may already have run. Recover its file, never submit it twice.
          if (!(await Bun.file(path).exists()))
            throw new Error(
              "Interrupted. The provider may have processed this picture. It was not retried.",
            );
          const { width, height } = await new Bun.Image(path).metadata();
          done = { width, height, notes: ["Recovered after restart. Checks incomplete."] };
        } else {
          const source = "files" in request ? await read(request.files[i]!) : undefined;
          references ??= await Promise.all((request.references ?? []).map(read));
          if ("mask" in request)
            mask ??= typeof request.mask === "string" ? await read(request.mask) : request.mask;
          const { key, provider } = request.prompt
            ? await store.resolve("files" in request ? "edit" : "create", request.provider)
            : { key: "", provider: "openai" as const };
          job.pending = true;
          await this.#save(job);
          if (this.#closing) return;
          if (!current(job) || signal.aborted) break;
          done = await run(
            {
              ...request,
              prompt: request.prompt ?? "",
              source,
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
        asset = { id, title: id + ".png", kind: "image", mime: "image/png" };
        // Only the warning crosses the job boundary. Similarity measurements stay in memory.
        job.results.push({
          width: done.width,
          height: done.height,
          notes: done.notes,
          file: uploadReference(id),
        });
        text.push(done.width + " × " + done.height, ...done.notes);
      } catch (error) {
        if (this.#closing) return;
        const message = error instanceof Error ? error.message : "Picture failed.";
        job.results.push({ error: message });
        text.push(message);
      }
      if (this.#closing) return;
      job.pending = false;
      if (current(job) && !signal.aborted) publish(job, text.join(" · "), asset);
      await this.#save(job);
    }
    if (!this.#closing && (signal.aborted || !current(job))) {
      job.stopped = true;
      await this.#save(job);
    }
  }
}
