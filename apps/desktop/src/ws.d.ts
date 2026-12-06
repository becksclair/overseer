declare module "ws" {
  import type { ClientRequest, IncomingMessage } from "node:http";

  export interface WebSocketClientOptions {
    headers?: Record<string, string>;
    handshakeTimeout?: number;
    maxPayload?: number;
  }

  export default class WebSocketClient {
    static readonly CONNECTING: 0;
    static readonly OPEN: 1;
    static readonly CLOSING: 2;
    static readonly CLOSED: 3;

    readonly readyState: number;
    readonly bufferedAmount: number;

    constructor(address: string | URL, options?: WebSocketClientOptions);

    send(data: string, cb?: (err?: Error) => void): void;
    close(code?: number, data?: string): void;
    terminate(): void;

    on(event: "open", listener: () => void): this;
    on(event: "message", listener: (data: unknown) => void): this;
    on(event: "close", listener: (code: number, reason: Buffer) => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    on(
      event: "unexpected-response",
      listener: (request: ClientRequest, response: IncomingMessage) => void,
    ): this;

    once(event: "open", listener: () => void): this;
    once(event: "message", listener: (data: unknown) => void): this;
    once(event: "close", listener: (code: number, reason: Buffer) => void): this;
    once(event: "error", listener: (error: Error) => void): this;
    once(
      event: "unexpected-response",
      listener: (request: ClientRequest, response: IncomingMessage) => void,
    ): this;

    addEventListener(type: "open", listener: () => void): void;
    addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
    addEventListener(
      type: "close",
      listener: (event: { code?: number; reason?: string; wasClean?: boolean }) => void,
    ): void;
    addEventListener(type: "error", listener: () => void): void;
  }
}
