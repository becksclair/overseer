import { IT_OPENAI_LIVE_PROMPTS } from "./it-IT.ts";
import { defineLocaleCatalog, forLocale, type VoiceLocale } from "@overseer/protocol";
import { EN_OPENAI_LIVE_PROMPTS, type OpenAiLivePrompts } from "./en.ts";
import { ES_ES_OPENAI_LIVE_PROMPTS } from "./es-ES.ts";

export type {
  AcknowledgedStatus,
  AnalysisModePrompts,
  CallWorkFailure,
  CapabilitiesParts,
  DesktopAppendsInput,
  DesktopHostLabelInput,
  DesktopHostScope,
  DesktopReportInput,
  DesktopStatusPrompts,
  DesktopStopInput,
  DesktopTaskInput,
  FileChangeCounts,
  FunctionOutputPrompts,
  OpenAiLivePrompts,
  ReconnectUpdate,
  WaitingStatus,
  WorkState,
} from "./en.ts";
export {
  type AskedOn,
  isUnconfirmedJob,
  type OpenWorkLine,
  type OpenWorkState,
  openWorkText,
} from "./open-work.ts";
export { EN_OPENAI_LIVE_PROMPTS } from "./en.ts";
export { ES_ES_OPENAI_LIVE_PROMPTS } from "./es-ES.ts";

export const OPENAI_LIVE_PROMPTS = defineLocaleCatalog<OpenAiLivePrompts>({
  en: EN_OPENAI_LIVE_PROMPTS,
  "es-ES": ES_ES_OPENAI_LIVE_PROMPTS,
  "it-IT": IT_OPENAI_LIVE_PROMPTS,
});

export function openAiPrompts(locale?: VoiceLocale | null): OpenAiLivePrompts {
  return forLocale(OPENAI_LIVE_PROMPTS, locale);
}
