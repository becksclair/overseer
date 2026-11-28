import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  problemImageMimeSchema,
  type OperatorModelChoice,
  type ProblemReportRequest,
  type ProblemReportResult,
  type SettingsCapabilities,
} from "@overseer/protocol";
import { ArrowUp, LoaderCircle, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";
import { includeCurrentModel } from "./operator-picker";
import { OperatorModelPage } from "./operator-model-page";

type Providers = SettingsCapabilities["operator"]["providers"];
type ReportHost = {
  button: HTMLButtonElement;
  host: HTMLElement;
  getSessionId(): string | undefined;
  getDefaultModel(): Promise<OperatorModelChoice>;
  getProviders(search?: string): Promise<Providers>;
  send(report: ProblemReportRequest): Promise<ProblemReportResult>;
  openThread(link: string): void | Promise<void>;
  platform: ProblemReportRequest["platform"];
};

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Couldn't complete the request.";
}

async function readImage(file: File): Promise<ProblemReportRequest["images"][number]> {
  const reader = new FileReader();
  const dataBase64 = await new Promise<string>((resolve, reject) => {
    reader.addEventListener("error", () => reject(new Error(`Couldn’t read ${file.name}.`)));
    reader.addEventListener("load", () => resolve(String(reader.result).split(",")[1]!));
    reader.readAsDataURL(file);
  });
  return { name: file.name, mime: problemImageMimeSchema.parse(file.type), dataBase64 };
}

function ReportComposer({
  host,
  dialog,
  sessionId,
}: {
  host: ReportHost;
  dialog: HTMLDialogElement;
  sessionId?: string;
}) {
  const [description, setDescription] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [defaultModel, setDefaultModel] = useState<OperatorModelChoice>();
  const [choice, setChoice] = useState<OperatorModelChoice>();
  const [providers, setProviders] = useState<Providers>();
  const pickerOpening = useRef(0);
  const [modelNotice, setModelNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ProblemReportResult>();
  const selectedModel = choice ?? defaultModel;
  const requestId = useRef<string | undefined>(undefined);
  const modelDialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const descriptionInput = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let active = true;
    descriptionInput.current?.focus();
    host.getDefaultModel().then(
      (model) => {
        if (active) setDefaultModel(model);
      },
      () => {
        if (active)
          setModelNotice(
            "T3’s default could not be read. Choose a model or send with the T3 default.",
          );
      },
    );
    return () => {
      active = false;
    };
  }, [host]);

  useEffect(() => {
    const cancel = (event: Event) => {
      if (busy) event.preventDefault();
    };
    dialog.addEventListener("cancel", cancel);
    return () => dialog.removeEventListener("cancel", cancel);
  }, [busy, dialog]);

  function edit() {
    requestId.current = undefined;
    setError("");
  }
  async function openModels() {
    const picker = modelDialog.current!;
    const opening = ++pickerOpening.current;
    setProviders([]);
    picker.showModal();
    try {
      const catalog = await includeCurrentModel(
        await host.getProviders(),
        selectedModel,
        host.getProviders,
      );
      if (!picker.open || opening !== pickerOpening.current) return;
      setProviders(catalog);
      if (!catalog.length) throw new Error("The T3 model catalog is unavailable.");
    } catch (cause) {
      if (picker.open && opening === pickerOpening.current) {
        picker.close();
        setError(errorText(cause));
      }
    }
  }
  function addFiles(added: File[]) {
    const all = [...files, ...added];
    if (!added.length) return;
    if (
      all.length > MAX_ATTACHMENT_FILES ||
      all.some((f) => f.size > MAX_ATTACHMENT_BYTES) ||
      all.reduce((sum, f) => sum + f.size, 0) > MAX_ATTACHMENT_TOTAL_BYTES
    ) {
      setError("Attach up to five images, 10 MiB each and 20 MiB in total.");
      return;
    }
    if (
      added.some(
        (f) => !f.size || !problemImageMimeSchema.safeParse(f.type).success || f.name.length > 200,
      )
    ) {
      setError(
        "Choose a PNG, JPEG, WebP, GIF, or AVIF image with a filename under 201 characters.",
      );
      return;
    }
    edit();
    setFiles(all);
  }
  async function send() {
    if (busy || !description.trim()) return;
    setBusy(true);
    setError("");
    try {
      setResult(
        await host.send({
          requestId: (requestId.current ??= crypto.randomUUID()),
          description: description.trim(),
          platform: host.platform,
          sessionId,
          choice,
          images: await Promise.all(files.map(readImage)),
        }),
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <header>
        <h2 className="ui-alert-dialog-title">{result ? "Report sent" : "Report problem"}</h2>
        <Button
          variant="ghost"
          size="icon"
          type="button"
          aria-label="Close report"
          disabled={busy}
          onClick={() => dialog.close()}
        >
          <X size={18} />
        </Button>
      </header>
      {result ? (
        <Button
          type="button"
          onClick={async () => {
            try {
              await host.openThread(result.link);
            } catch (cause) {
              setError(errorText(cause));
            }
          }}
        >
          Open in T3
        </Button>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <div className="report-composer">
            <textarea
              ref={descriptionInput}
              aria-label="Problem or requested change"
              rows={4}
              maxLength={16000}
              placeholder="What went wrong, or what would you like changed?"
              value={description}
              disabled={busy}
              onChange={(e) => {
                edit();
                setDescription(e.target.value);
              }}
            />
            {!!files.length && (
              <ul aria-label="Attached images">
                {files.map((file, i) => (
                  <li key={i}>
                    <span title={file.name}>{file.name}</span>
                    <Button
                      variant="ghost"
                      size="icon"
                      type="button"
                      aria-label={`Remove ${file.name}`}
                      disabled={busy}
                      onClick={() => {
                        edit();
                        setFiles(files.filter((_, j) => j !== i));
                      }}
                    >
                      <X size={14} />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="report-actions">
              <input
                ref={fileInput}
                hidden
                type="file"
                accept="image/*"
                multiple
                onChange={(e) => {
                  addFiles(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
              <Button
                variant="ghost"
                size="icon"
                type="button"
                title="Attach images"
                aria-label="Attach images"
                disabled={busy}
                onClick={() => fileInput.current?.click()}
              >
                <Plus size={20} />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className="report-choice"
                aria-label="Choose report model and reasoning"
                aria-haspopup="dialog"
                disabled={busy}
                onClick={() => void openModels()}
              >
                <span
                  className="chat-provider-icon"
                  data-provider={selectedModel?.instanceId}
                  aria-hidden="true"
                />
                <span>
                  {selectedModel
                    ? [selectedModel.model, selectedModel.effort].filter(Boolean).join(" · ")
                    : "T3 default"}
                </span>
              </Button>
              <Button
                type="submit"
                size="icon"
                className="report-send"
                aria-label={busy ? "Sending…" : "Send"}
                title="Send"
                disabled={busy || !description.trim()}
              >
                {busy ? <LoaderCircle size={20} /> : <ArrowUp size={20} />}
              </Button>
            </div>
          </div>
          <p>
            {sessionId
              ? "Sends this conversation and your images to T3."
              : "Sends your request and images to T3."}{" "}
            T3 files a GitHub issue and can merge and release verified changes.
          </p>
          {modelNotice && !choice && <p role="status">{modelNotice}</p>}
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      <dialog
        ref={modelDialog}
        className="operator-picker-dialog"
        aria-label="Report model and reasoning"
        onClose={() => {
          pickerOpening.current++;
          setProviders(undefined);
        }}
      >
        {providers && modelDialog.current && (
          <OperatorModelPage
            key={providers.length ? "ready" : "loading"}
            dialog={modelDialog.current}
            providers={providers}
            current={selectedModel}
            allowInitialChoice
            message={providers.length ? "" : "Loading models…"}
            searchCatalog={host.getProviders}
            save={async (value) => {
              edit();
              setChoice(value);
              modelDialog.current?.close();
            }}
          />
        )}
      </dialog>
    </>
  );
}

export function mountProblemReporter(host: ReportHost) {
  const dialog = document.createElement("dialog");
  dialog.className = "problem-report-dialog";
  dialog.setAttribute("aria-label", "Report problem");
  host.host.append(dialog);
  const root = createRoot(dialog);
  dialog.addEventListener("close", () => {
    if (!dialog.open) root.render(null);
  });
  host.button.addEventListener("click", () => {
    if (dialog.open) return;
    root.render(<ReportComposer host={host} dialog={dialog} sessionId={host.getSessionId()} />);
    dialog.showModal();
  });
}
