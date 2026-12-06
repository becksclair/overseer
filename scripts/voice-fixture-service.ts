import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type VoiceFixtureService = {
  openai_base_url: string;
  token: string;
  capabilities: { speech: boolean; transcriptions: boolean };
};

type Dependencies = {
  readText?: (path: string) => Promise<string>;
  fetchHealth?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
};

function discoveryPath(environment: NodeJS.ProcessEnv): string {
  const state = environment.XDG_STATE_HOME ?? join(environment.HOME ?? "", ".local/state");
  return join(state, "codex-voice/transcriber.json");
}

function validateDiscovery(value: unknown): VoiceFixtureService {
  if (!value || typeof value !== "object")
    throw new Error("codex-voice discovery is not an object");
  const candidate = value as Partial<VoiceFixtureService>;
  if (
    typeof candidate.openai_base_url !== "string" ||
    candidate.openai_base_url.length === 0 ||
    typeof candidate.token !== "string" ||
    candidate.token.length === 0 ||
    candidate.capabilities?.speech !== true ||
    candidate.capabilities.transcriptions !== true
  )
    throw new Error("codex-voice speech and transcription discovery is incomplete");
  return candidate as VoiceFixtureService;
}

export async function resolveVoiceFixtureService(
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: Dependencies = {},
): Promise<VoiceFixtureService> {
  const readText = dependencies.readText ?? ((path: string) => readFile(path, "utf8"));
  try {
    return validateDiscovery(JSON.parse(await readText(discoveryPath(environment))) as unknown);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const token = environment.VOICE_HELIASAR_API_KEY;
  if (!token)
    throw new Error(
      "codex-voice local discovery is absent and VOICE_HELIASAR_API_KEY is unavailable",
    );
  const baseUrl = (
    environment.OVERSEER_VOICE_FIXTURE_BASE_URL ?? "https://voice.heliasar.com/v1"
  ).replace(/\/+$/, "");
  const healthUrl = `${baseUrl.replace(/\/v1$/, "")}/healthz`;
  const response = await (dependencies.fetchHealth ?? fetch)(healthUrl, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok)
    throw new Error(`voice fixture service health check failed (${response.status})`);
  const health = (await response.json()) as {
    capabilities?: { speech?: boolean; transcriptions?: boolean };
  };
  if (health.capabilities?.speech !== true || health.capabilities.transcriptions !== true)
    throw new Error("voice fixture service lacks speech or transcription capability");
  return {
    openai_base_url: baseUrl,
    token,
    capabilities: { speech: true, transcriptions: true },
  };
}

export async function transcribeVoiceFixture(
  service: Pick<VoiceFixtureService, "openai_base_url" | "token">,
  audioPath: string,
): Promise<string> {
  const form = new FormData();
  form.set("model", "whisper-1");
  form.set("file", Bun.file(audioPath), "agent-output.wav");
  const response = await fetch(`${service.openai_base_url}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${service.token}` },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`codex-voice transcription returned HTTP ${response.status}`);
  const body = (await response.json()) as { text?: string };
  return String(body.text ?? "")
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]+/g, " ")
    .trim();
}

export function voiceTranscriptLeaksInternalArchitecture(normalized: string): boolean {
  return /(^| )(BACKEND|OPERATOR|HANDOFF|DELEGATE|DELEGATED|DELEGATING|DELEGATION)( |$)/.test(
    normalized,
  );
}
