import { ASKED_IN_APP, type AskedBy } from "@overseer/operator-contract";
import { BrainOperatorManager } from "../index.ts";

/**
 * A manager for tests in which it does not matter who asks: it is the owner, in the app. The
 * daemon's own has no such default, so that who asked cannot be left out there.
 */
export class OwnersManager extends BrainOperatorManager {
  override create(
    ...[sessionId, generation, model, mode = "full-access", askedBy = ASKED_IN_APP]: [
      sessionId: string,
      generation: number,
      model: Parameters<BrainOperatorManager["create"]>[2],
      mode?: Parameters<BrainOperatorManager["create"]>[3],
      askedBy?: AskedBy,
    ]
  ) {
    return super.create(sessionId, generation, model, mode, askedBy);
  }

  override bind(target: Parameters<BrainOperatorManager["bind"]>[0], askedBy = ASKED_IN_APP) {
    return super.bind(target, askedBy);
  }

  override continuedRecords(
    records: Parameters<BrainOperatorManager["continuedRecords"]>[0],
    threadId: string,
    askedBy = ASKED_IN_APP,
  ) {
    return super.continuedRecords(records, threadId, askedBy);
  }
}
