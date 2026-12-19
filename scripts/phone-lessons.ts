/** Local maintenance only. No phone, HTTP, MCP or operator tool exposes this authority. */
import { lstatSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  resolveLearningLibrary,
  resolvePhoneCallLearningPath,
} from "../apps/control/src/learning/library.ts";
import { PhoneCallLearningStore } from "../apps/control/src/phone-call-learning.ts";

const usage =
  "bun scripts/phone-lessons.ts (--production-owner | --profile NAME) list | approve ID --direction inbound|outbound [--lesson TEXT] | revoke ID";

function run() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      "production-owner": { type: "boolean" },
      profile: { type: "string" },
      direction: { type: "string" },
      lesson: { type: "string" },
    },
  });
  const productionOwner = values["production-owner"] === true;
  if (productionOwner === Boolean(values.profile)) throw new Error(usage);
  if (productionOwner && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new Error("Production phone lessons require an interactive owner terminal");
  const library = resolveLearningLibrary({
    productionOwner,
    profile: productionOwner ? "production" : values.profile,
  });
  if (!library.enabled) throw new Error(library.disabledReason);
  const file = lstatSync(resolvePhoneCallLearningPath(library));
  if (!file.isFile() || file.uid !== process.getuid?.())
    throw new Error("Expected your own regular phone learning database");
  const [action] = positionals;
  const store = new PhoneCallLearningStore({ library });
  try {
    if (action === "list" && positionals.length === 1) {
      for (let offset = 0; ; offset += 500) {
        const page = store.listCandidates({ limit: 500, offset });
        for (const item of page) {
          const {
            candidateId,
            status,
            directions,
            occurrenceCount,
            approvedLessonText,
            proposedLesson,
          } = item;
          console.log(
            JSON.stringify({
              candidateId,
              status,
              directions,
              occurrenceCount,
              lesson: approvedLessonText ?? proposedLesson,
            }),
          );
        }
        if (page.length < 500) break;
      }
      return;
    }
    const candidateId = positionals[1];
    if (positionals.length !== 2 || !candidateId || (action !== "approve" && action !== "revoke"))
      throw new Error(usage);
    const current = store.getCandidate(candidateId);
    if (!current) throw new Error("Unknown candidate");
    const direction = values.direction;
    if (action === "approve" && direction !== "inbound" && direction !== "outbound")
      throw new Error(usage);
    if (action === "revoke" && (direction || values.lesson)) throw new Error(usage);
    const editedLessonText = values.lesson ?? current.approvedLessonText ?? current.proposedLesson;
    if (productionOwner) {
      console.log(JSON.stringify({ action, candidateId, direction, lesson: editedLessonText }));
      if (prompt("Type the candidate ID to confirm:") !== candidateId)
        throw new Error("Not confirmed");
    }
    const input = { candidateId, actorTrustTier: "owner" as const, actorId: "local-owner" };
    if (action === "approve" && (direction === "inbound" || direction === "outbound")) {
      store.approveImprovement({ ...input, editedLessonText, directions: [direction] });
    } else store.rejectImprovement(input);
    console.log(JSON.stringify({ candidateId, status: store.getCandidate(candidateId)?.status }));
  } finally {
    store.close();
  }
}

run();
