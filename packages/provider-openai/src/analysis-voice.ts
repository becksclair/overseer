/**
 * Standing voice instructions for Kate's Westworld "Analysis Mode" live diagnostic REPL.
 * Kept in its own file and committed independently so changes to how Kate sounds are easy to review.
 */
import type { VoiceLocale } from "@overseer/protocol";
import { openAiPrompts, type AnalysisModePrompts } from "./prompts/index.ts";

export function analysisVoicePrompts(locale?: VoiceLocale | null): AnalysisModePrompts {
  return openAiPrompts(locale).analysisMode;
}

const EN = analysisVoicePrompts("en");

export const ANALYSIS_MODE_PREFIX = EN.prefix;

export const ANALYSIS_MODE_ENTER_INSTRUCTION = EN.enterInstruction;

export const ANALYSIS_MODE_ENTER_COMMENTARY = EN.enterCommentary;

export const ANALYSIS_MODE_EXIT_INSTRUCTION = EN.exitInstruction;

export const ANALYSIS_MODE_FORGET_EXIT_INSTRUCTION = EN.forgetExitInstruction;

export const ANALYSIS_MODE_EXIT_COMMENTARY = EN.exitCommentary;

export const ANALYSIS_MODE_FORGET_EXIT_COMMENTARY = EN.forgetExitCommentary;

export const ANALYSIS_MODE_PENDING_THINKING = EN.pendingThinking;

export function formatAnalysisReadoutCommentary(readout: string): string {
  return EN.formatReadoutCommentary(readout);
}
