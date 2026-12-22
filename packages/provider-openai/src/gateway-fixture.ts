export class FakeSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  readyState = 1;

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  emit(event: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

export const SAMPLE_ANSWER_SDP = [
  "v=0",
  "o=- 67890 2 IN IP4 10.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=ice-pwd:servericepassword987654",
].join("\r\n");

export const budget = (
  maxItems: number,
  maxUtf8Bytes: number,
  includedItems: number,
  bytes: number,
) => ({
  maxItems,
  maxUtf8Bytes,
  includedItems,
  includedUtf8Bytes: bytes,
  truncatedItems: 0,
});
