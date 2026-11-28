import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { groupRows } from "./model.ts";
import { CompactionDivider } from "./timeline.tsx";

test("a compaction row stands alone and renders as a labelled divider", () => {
  const row = { id: "c1", role: "compaction" as const, text: "Context compacted 91% → 34%" };
  expect(groupRows([row])).toEqual([{ kind: "row", row }]);
  const html = renderToStaticMarkup(<CompactionDivider row={row} />);
  expect(html).toContain('role="separator"');
  expect(html).toContain('aria-label="Context compacted 91% → 34%"');
  expect(html).toContain("chat-compaction-rule");
});
