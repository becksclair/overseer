import {
  problemReportResultSchema,
  settingsErrorResponseSchema,
  type VoiceLocale,
} from "@overseer/protocol";
import { useRef, useState } from "react";
import { Button } from "../button.tsx";
import { useSettingRefresh } from "./setting-refresh.ts";

export type MemoryCheckApi = {
  memoryCheck(request?: { requestId: string; focus: string }): Promise<unknown>;
  language(): VoiceLocale | undefined;
  openThread(link: string): void | Promise<void>;
};

export const checkTexts = {
  en: {
    title: "Memory and skills",
    start: "Check memory and skills",
    retry: "Retry check",
    about:
      "See what I remember and how I use the skills I’ve learned. I’ll send you the verdict in chat and suggest fixes in T3.",
    focus: "Anything special to look at?",
    optional: "Optional",
    running: "Check in progress",
    starting: "Starting check…",
    last: "Last checked",
    failed: "Check interrupted",
    open: "Open in T3",
    offline: "Can’t reach T3 to confirm the check.",
    unavailable: "Can’t reach Overseer.",
    linkError: "Couldn’t open the thread.",
  },
  "es-ES": {
    title: "Memoria y habilidades",
    start: "Revisar memoria y habilidades",
    retry: "Reintentar",
    about:
      "Comprueba qué recuerdo y cómo uso las habilidades que he aprendido. Te enviaré el resultado por el chat y propondré mejoras en T3.",
    focus: "¿Algo en especial que quieras revisar?",
    optional: "Opcional",
    running: "Revisión en curso",
    starting: "Iniciando revisión…",
    last: "Última revisión",
    failed: "Revisión interrumpida",
    open: "Abrir en T3",
    offline: "No puedo confirmar la revisión con T3.",
    unavailable: "No puedo conectar con Overseer.",
    linkError: "No pude abrir el hilo.",
  },
  "it-IT": {
    title: "Memoria e competenze",
    start: "Verifica memoria e competenze",
    retry: "Riprova",
    about:
      "Scopri cosa ricordo e come uso le competenze che ho acquisito. Ti invierò il risultato in chat e proporrò miglioramenti in T3.",
    focus: "Qualcosa da verificare in particolare?",
    optional: "Facoltativo",
    running: "Verifica in corso",
    starting: "Avvio della verifica…",
    last: "Ultima verifica",
    failed: "Verifica interrotta",
    open: "Apri in T3",
    offline: "Non riesco a confermare la verifica con T3.",
    unavailable: "Non riesco a connettermi a Overseer.",
    linkError: "Non ho potuto aprire la conversazione.",
  },
};

function read(value: unknown) {
  if (!value || typeof value !== "object" || !("state" in value)) {
    const failure = settingsErrorResponseSchema.safeParse(value);
    throw new Error(failure.data?.error.message);
  }
  return {
    state: String(value.state),
    requestId: "requestId" in value ? value.requestId : undefined,
    link: "link" in value ? problemReportResultSchema.shape.link.parse(value.link) : undefined,
    started: "startedAt" in value ? new Date(String(value.startedAt)) : undefined,
    unreachable: "unreachable" in value && value.unreachable === true,
  };
}

export function MemoryCheckSetting({ api }: { api: MemoryCheckApi }) {
  const [check, setCheck] = useState<ReturnType<typeof read>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [focus, setFocus] = useState("");
  const request = useRef<string | undefined>(undefined);
  const locale = api.language() ?? "en";
  const t = checkTexts[locale];
  const running = check?.state === "running";
  const starting = busy || check?.state === "starting";
  const retry = check?.state === "retry";
  function show(value: ReturnType<typeof read>) {
    setCheck(value);
    if (
      value.link &&
      request.current &&
      (value.state === "running" || value.requestId === request.current)
    ) {
      request.current = undefined;
      setFocus("");
    }
    const unconfirmed = request.current && value.state !== "starting";
    // The automatic status read after a failed POST must keep the actual reason.
    if (!unconfirmed) setError(value.unreachable || value.state === "retry" ? t.offline : "");
  }
  useSettingRefresh(
    "memory",
    api,
    busy,
    async () => read(await api.memoryCheck()),
    show,
    (cause) => setError((cause instanceof Error && cause.message) || t.unavailable),
  );

  async function start() {
    if (running || starting) return;
    setBusy(true);
    setError("");
    try {
      const requestId = (request.current ??= crypto.randomUUID());
      show(read(await api.memoryCheck({ requestId, focus: focus.trim() })));
    } catch (cause) {
      setError((cause instanceof Error && cause.message) || t.offline);
    } finally {
      setBusy(false);
    }
  }
  const link = check?.link;
  return (
    <fieldset className="chat-preferences memory-check" aria-label={t.title} lang={locale}>
      <p className="chat-preferences-note">{t.about}</p>
      {!running && (
        <>
          <label htmlFor="memory-check-focus">{t.focus}</label>
          <input
            id="memory-check-focus"
            type="text"
            placeholder={t.optional}
            value={focus}
            disabled={starting || retry}
            onChange={(event) => {
              request.current = undefined;
              setError("");
              setFocus(event.currentTarget.value);
            }}
          />
          <Button type="button" disabled={starting} onClick={() => void start()}>
            {retry ? t.retry : t.start}
          </Button>
        </>
      )}
      <div role="status">
        {starting
          ? t.starting
          : running
            ? t.running
            : check?.started &&
              link && (
                <>
                  {check.state === "failed" ? t.failed : t.last} ·{" "}
                  <time dateTime={check.started.toISOString()}>
                    {check.started.toLocaleString(locale, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </time>
                </>
              )}
        {!starting && link && (
          <>
            {" "}
            <a
              href={link}
              onClick={async (event) => {
                event.preventDefault();
                try {
                  await api.openThread(link);
                } catch {
                  setError(t.linkError);
                }
              }}
            >
              {t.open}
            </a>
          </>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
    </fieldset>
  );
}
