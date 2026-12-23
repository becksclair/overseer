/**
 * Preloaded into the lab's daemon. Keeps the words of every append the daemon sends to the live
 * session, which its own log leaves out for private context. The call page sees each one
 * acknowledged under the same event ID. Nothing the daemon does changes.
 */
import { appendFileSync } from "node:fs";

export type Appended = {
  at: number;
  providerSessionId: string;
  kind: string;
  eventId: string;
  content: string;
};

type Send = (this: { url: string }, ...args: unknown[]) => void;

const log = process.env.OVERSEER_AWARENESS_TAP;
if (log) {
  // Only the provider package depends on `ws`. Bun gives every importer the same class.
  const name: string = "ws";
  const { default: Socket } = (await import(name)) as { default: { prototype: { send: Send } } };
  const { send } = Socket.prototype;
  Socket.prototype.send = function (...args) {
    const session = /\/sessions\/([^/]+)\/attach/.exec(this.url)?.[1];
    if (session && typeof args[0] === "string") {
      const frame = JSON.parse(args[0]) as { type?: string; event_id: string; content: string };
      const kind = /^session\.(thinking|instructions|commentary)\.append$/.exec(
        frame.type ?? "",
      )?.[1];
      if (kind) {
        const appended: Appended = {
          at: Date.now(),
          providerSessionId: session,
          kind,
          eventId: frame.event_id,
          content: frame.content,
        };
        appendFileSync(log, JSON.stringify(appended) + "\n", { mode: 0o600 });
      }
    }
    return Reflect.apply(send, this, args);
  };
}
