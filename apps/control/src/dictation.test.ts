import { expect, test } from "bun:test";
import { createDictationTranscriber } from "@overseer/provider-openai";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";

test("only a paired client can send compressed dictation, billed once by duration", async () => {
  const ledger = new Ledger(":memory:");
  const costs: number[] = [];
  let upload: FormData | undefined;
  const service = createControlService({
    ledger,
    authenticate: (request) =>
      request.headers.get("authorization") === "paired" ? { kind: "admin" } : false,
    transcribeDictation: createDictationTranscriber({
      apiKey: "fixture",
      fetch: async (url, init) => {
        expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
        upload = init.body as FormData;
        return Response.json({ text: "Ciao, ¿cómo estás?" });
      },
      onUsage: (usage) => {
        costs.push(usage.reportedCostUsd!);
      },
    }),
  });
  const post = (authorization: string) =>
    fetch(`http://127.0.0.1:${service.port}/v1/dictation?seconds=30`, {
      method: "POST",
      headers: { authorization, "content-type": "audio/webm;codecs=opus" },
      body: "compressed",
    });
  try {
    expect((await post("unknown")).status).toBe(401);
    expect(await (await post("paired")).json()).toEqual({ text: "Ciao, ¿cómo estás?" });
    expect(upload!.get("model")).toBe("gpt-transcribe");
    expect(upload!.has("language")).toBe(false);
    expect(upload!.has("languages[]")).toBe(false);
    expect(upload!.get("prompt")).toContain("Write numbers as digits");
    expect(await (upload!.get("file") as File).text()).toBe("compressed");
    expect(costs).toEqual([0.00225]);
  } finally {
    await service.close();
    ledger.close();
  }
});
