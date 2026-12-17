import { AsyncLocalStorage } from "node:async_hooks";
import { registerRuntimeSecret } from "./diagnostic-sanitize.ts";

/** What an event belongs to. `task` is the command id of one operator run. */
export type DiagnosticScope = {
  session?: string | undefined;
  task?: string | undefined;
  step?: string | undefined;
};
export type DiagnosticFields = DiagnosticScope & Record<string, unknown>;
type Sink = {
  record: (type: string, fields: DiagnosticFields) => void;
  protect: (text: string) => void;
};

const sinks = new Set<Sink>();
const scopes = new AsyncLocalStorage<DiagnosticScope>();

export const diagnosticsOn = () => sinks.size > 0;

/**
 * Offers one event to the local diagnostics log. Does nothing while the log is off, and never
 * throws, so a call site needs no guard. The sink removes secrets, images and oversized values.
 */
export function note(type: string, fields: DiagnosticFields = {}): void {
  for (const sink of sinks)
    try {
      sink.record(type, { ...scopes.getStore(), ...fields });
    } catch {
      // The sink counts its own failures.
    }
}

/** Keeps text that a protected field received out of everything recorded from now on. */
export function protectText(text: string): void {
  registerRuntimeSecret(text);
  for (const sink of sinks) sink.protect(text);
}

/** Events noted while `work` runs, including its asynchronous part, belong to `scope`. */
export function withDiagnosticScope<T>(scope: DiagnosticScope, work: () => T): T {
  return sinks.size ? scopes.run({ ...scopes.getStore(), ...scope }, work) : work();
}

export function addDiagnosticSink(sink: Sink): () => void {
  sinks.add(sink);
  return () => void sinks.delete(sink);
}
