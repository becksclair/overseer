import { HindsightMemoryError, readBoundedText } from "./hindsight-memory-mcp.ts";
import { HindsightMemory, memoryRetainInput, memoryRetainRequestId } from "./hindsight-memory.ts";

const usage = "Usage: overseerd memory recall|retain < request.json";
const retainRequest = memoryRetainInput.extend({ requestId: memoryRetainRequestId });

export async function hindsightMemoryCommand(args: string[]) {
  let memory: HindsightMemory | undefined;
  try {
    if (args.length === 1 && args[0] === "--help") {
      console.log(usage);
      return;
    }
    if (args.length !== 1 || (args[0] !== "recall" && args[0] !== "retain"))
      throw new HindsightMemoryError("input", usage);

    memory = new HindsightMemory(process.env);
    let request: unknown;
    try {
      request = JSON.parse(await readBoundedText(Bun.stdin.stream(), 96 * 1024));
    } catch {
      throw new HindsightMemoryError("input", "Provide one JSON request on standard input.");
    }
    if (args[0] === "recall") {
      console.log(JSON.stringify(await memory.recall(request)));
    } else {
      const input = retainRequest.safeParse(request).data;
      if (!input)
        throw new HindsightMemoryError(
          "input",
          "Provide a retain request ID and nonempty content.",
        );
      const { requestId, ...content } = input;
      console.log(JSON.stringify(await memory.retain(requestId, content)));
    }
  } catch (error) {
    if (!(error instanceof HindsightMemoryError)) throw error;
    console.error(`overseerd memory: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await memory?.close();
  }
}
