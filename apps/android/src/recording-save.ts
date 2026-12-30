export type RecordingChunk =
  | { id: string; offset: number; data: string; last: boolean }
  | { id: string; cancel: true };

export async function saveRecording(blob: Blob, send: (part: RecordingChunk) => Promise<void>) {
  const id = crypto.randomUUID();
  const size = 24 * 1024;
  try {
    for (let offset = 0; offset < blob.size; offset += size) {
      const bytes = new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer());
      await send({
        id,
        offset,
        data: btoa(String.fromCharCode(...bytes)),
        last: offset + bytes.length === blob.size,
      });
    }
  } catch (error) {
    await send({ id, cancel: true }).catch(() => {});
    throw error;
  }
}
