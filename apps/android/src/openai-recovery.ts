export async function acknowledgeThenPresentRecoveredOpenAiResult(
  throughCursor: number,
  acknowledge: () => Promise<void>,
  present: () => boolean,
) {
  await acknowledge();
  try {
    return { throughCursor, presented: present() };
  } catch {
    return { throughCursor, presented: false };
  }
}
