const local = async (_url: string | Request | URL, options?: RequestInit) => {
  const body = options?.body;
  if (body instanceof FormData) {
    const file = body.get("image[]");
    if (!(file instanceof Blob)) throw new Error("Missing image input");
    const [width, height] = String(body.get("size")).split("x").map(Number);
    const original = Buffer.from(await file.arrayBuffer());
    const rendered =
      width && height
        ? await new Bun.Image(original).resize(width, height).png().buffer()
        : original;
    return Response.json({
      data: [{ b64_json: rendered.toString("base64") }],
    });
  }
  const data = JSON.parse(String(body)).input[0].data;
  return Response.json({ steps: [{ type: "model_output", content: [{ type: "image", data }] }] });
};

/** Only the isolated gallery lab loads this file. Keep the real worker and replace its image transport. */
if (Bun.isMainThread) {
  globalThis.Worker = new Proxy(Worker, {
    construct(target, args) {
      if (String(args[0]).endsWith("/picture-worker.ts"))
        return new target(args[0], { ...args[1], preload: import.meta.path });
      return Reflect.construct(target, args);
    },
  });
} else {
  globalThis.fetch = Object.assign(local, { preconnect: fetch.preconnect });
}
