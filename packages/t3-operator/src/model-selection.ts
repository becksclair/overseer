import {
  operatorModelSelectionSchema,
  type OperatorModelSelection,
} from "@overseer/operator-contract";
import type { T3McpClient } from "./mcp-client.ts";

// T3 treats a null option list as an inherited model's default options.
export const t3ModelSelectionSchema = operatorModelSelectionSchema.extend({
  options: operatorModelSelectionSchema.shape.options
    .nullable()
    .transform((options) => options ?? []),
});

export async function readThreadModelSelection(
  client: T3McpClient,
  threadId: string,
): Promise<OperatorModelSelection> {
  const { modelSelection } = await client.call<{ modelSelection: unknown }>("t3_thread_configure", {
    threadId,
  });
  return t3ModelSelectionSchema.parse(modelSelection);
}
