import type { ObjectiveLearned } from "@overseer/protocol";

/** Something it was told or found out, unless that was removed since. */
export const Learned = ({
  text: { text, isRemoved },
}: {
  text: Pick<ObjectiveLearned, "text" | "isRemoved">;
}) => (isRemoved ? <em className="objectives__removed">Removed with its source</em> : <>{text}</>);
