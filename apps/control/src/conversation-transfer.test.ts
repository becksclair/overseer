import { expect, test, setSystemTime } from "bun:test";
import { conversationReader } from "./conversation-fixture.ts";
import { handleConversationRoute } from "./conversation-routes.ts";
import { Ledger } from "./ledger.ts";
import { enrollPhone, exchange, revokePhone, startSession } from "./main-conversation-fixture.ts";

test("a phone or desktop can read the entire chat and catch up over a compressed link", async () => {
  const ledger = new Ledger(":memory:");
  setSystemTime(new Date("2026-01-01T00:00:00Z"));
  try {
    enrollPhone(ledger, "phone");
    startSession(ledger, "desk");
    const conversation = conversationReader(ledger);
    conversation.prepare();
    const read = (path: string, encoding?: string) =>
      handleConversationRoute({
        request: new Request("http://localhost/v1/conversation" + path, {
          headers: encoding ? { "Accept-Encoding": encoding } : {},
        }),
        match: path ? "updates" : "page",
        reader: { deviceId: "phone" },
        conversation,
      });
    const first = await read("", "gzip");
    expect(first.headers.get("content-encoding")).toBeNull();
    const { through } = await first.json();
    for (let i = 0; i < 40; i++)
      exchange(ledger, "desk", "Where is train " + i + "?", "En Málaga, vía " + i + ". 🚆");

    for (const path of ["", "/updates?after=" + encodeURIComponent(through)]) {
      const plain = await read(path);
      expect(plain.status).toBe(200);
      expect(plain.headers.get("content-encoding")).toBeNull();
      const original = await plain.bytes();
      const compressed = await read(path, "br, GZip, deflate");
      expect(compressed.headers.get("content-encoding")).toBe("gzip");
      expect(compressed.headers.get("vary")).toBe("Accept-Encoding");
      expect(compressed.headers.get("cache-control")).toBe("private, no-store");
      const bytes = await compressed.bytes();
      expect(bytes.length).toBeLessThan(original.length / 5);
      expect(Bun.gunzipSync(bytes)).toEqual(original);
      expect((await read(path, "gzip;q=0, *")).headers.get("content-encoding")).toBeNull();
    }
    const pending = [
      read("", "gzip"),
      read("/updates?after=" + encodeURIComponent(through), "gzip"),
    ];
    revokePhone(ledger, "phone");
    const denied = await Promise.all(pending);
    expect(denied.map((response) => response.status)).toEqual([403, 403]);
  } finally {
    setSystemTime();
    ledger.close();
  }
});
