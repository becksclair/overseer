/**
 * Preloaded into the lab's daemon. Keeps the words of every append the daemon sends to the live
 * session, which its own log leaves out for private context. The call page sees each one
 * acknowledged under the same event ID. Nothing the daemon does changes.
 */
import { channel } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";

export type Appended = {
  at: number;
  providerSessionId: string;
  kind: string;
  eventId: string;
  /** Of the handoff that it went out for. Recordings from before it was kept do not have it. */
  delegationId?: string | null;
  content: string;
};

/** An event of the live session as the daemon received it, by type alone. */
export type Received = { at: number; providerSessionId: string; received: string };

type Listener = (...args: unknown[]) => void;
type Socket = {
  url: string;
  send(...args: unknown[]): void;
  on(event: string, listener: Listener): unknown;
};

const log = process.env.OVERSEER_AWARENESS_TAP;
if (log) {
  channel("overseer.message-wake").subscribe((entry) =>
    appendFileSync(log + ".wakes", JSON.stringify(entry) + "\n", { mode: 0o600 }),
  );
  // Only the provider package depends on `ws`. Bun gives every importer the same class.
  const name: string = "ws";
  const { prototype } = ((await import(name)) as { default: { prototype: Socket } }).default;
  const { send, on } = prototype;
  const sessionOf = ({ url }: Socket) => /\/sessions\/([^/]+)\/attach/.exec(url)?.[1];
  const keep = (entry: Appended | Received) =>
    appendFileSync(log, JSON.stringify(entry) + "\n", { mode: 0o600 });

  prototype.send = function (...args) {
    const providerSessionId = sessionOf(this);
    if (providerSessionId && typeof args[0] === "string") {
      const frame = JSON.parse(args[0]) as {
        type?: string;
        event_id: string;
        delegation_id?: string | null;
        content: string;
      };
      const kind = /^session\.(thinking|instructions|commentary)\.append$/.exec(
        frame.type ?? "",
      )?.[1];
      if (kind)
        keep({
          at: Date.now(),
          providerSessionId,
          kind,
          eventId: frame.event_id,
          delegationId: frame.delegation_id ?? null,
          content: frame.content,
        });
    }
    return Reflect.apply(send, this, args);
  };
  prototype.on = function (event, listener) {
    const providerSessionId = sessionOf(this);
    if (event !== "message" || !providerSessionId)
      return Reflect.apply(on, this, [event, listener]);
    const heard: Listener = (...args) => {
      const { type } = JSON.parse(String(args[0])) as { type?: string };
      if (type) keep({ at: Date.now(), providerSessionId, received: type });
      listener(...args);
    };
    return Reflect.apply(on, this, [event, heard]);
  };
}
