/** Plays the live camera of a lab's phone: the daemon gets its frames just as the app sends them. */
const EVERY_MS = 1_000;
const LUMA = { width: 64, height: 36 };

export type LiveFrame = { jpeg: Uint8Array; width: number; height: number };

export function labCamera({
  url,
  headers,
  live,
}: {
  /** The camera route of the call. */
  url: string;
  headers: Record<string, string>;
  /** What the camera shows now. */
  live: () => Promise<LiveFrame>;
}) {
  let running: { id: string; since: number; isOn: boolean } | undefined;

  const request = async (method: "POST" | "DELETE", id: string, more = {}, body?: Uint8Array) => {
    const response = await fetch(url, {
      method,
      headers: { ...headers, "x-camera-id": id, ...more },
      ...(body && { body: new Uint8Array(body) }),
    });
    if (!response.ok)
      throw new Error(`Live camera: HTTP ${response.status} ${await response.text()}`);
  };
  const send = async ({ id, since }: { id: string; since: number }) => {
    const { jpeg, width, height } = await live();
    // The daemon looks at the brightness only to notice a change.
    const luma = new Uint8Array(LUMA.width * LUMA.height).fill(Bun.hash.crc32(jpeg) % 256);
    await request(
      "POST",
      id,
      {
        "x-frame-at-ms": String(Date.now() - since),
        "x-frame-size": `${width}x${height}`,
        "x-luma-size": `${LUMA.width}x${LUMA.height}`,
      },
      Buffer.concat([luma, jpeg]),
    );
  };

  return {
    /** Resolves once the daemon has the first frame, and so counts the camera as on. */
    async on() {
      if (running) return;
      const camera = (running = { id: crypto.randomUUID(), since: Date.now(), isOn: true });
      await send(camera);
      void (async () => {
        while (camera.isOn) {
          await Bun.sleep(EVERY_MS);
          if (camera.isOn) await send(camera);
        }
      })().catch((error: unknown) => {
        // A frame can still be on its way when the camera or the call ends.
        if (camera.isOn) console.error(error);
      });
    },
    async off() {
      const camera = running;
      if (!camera) return;
      running = undefined;
      camera.isOn = false;
      await request("DELETE", camera.id);
    },
  };
}
