export function gradeCompaction({ modelRequests, checkpoints, trace }) {
  const nativeRequests = modelRequests.filter(({ kind }) => kind === "compaction").length;
  const completed = checkpoints.filter(({ status }) => status === "completed");
  const prepared = new Set(
    trace
      .filter(({ event }) => event === "prepared")
      .map(({ sessionID, id }) => JSON.stringify([sessionID, id])),
  );
  const unmatched = [];
  const matchedTriggers = new Set();
  for (const { id, sessionID, trigger, metadata } of completed) {
    const preparation = metadata?.omPreparation;
    if (
      typeof preparation === "string" &&
      preparation &&
      prepared.delete(JSON.stringify([sessionID, preparation]))
    ) {
      matchedTriggers.add(trigger);
    } else {
      unmatched.push(id);
    }
  }
  const missingTriggers = ["manual", "provider-switch"].filter(
    (trigger) => !matchedTriggers.has(trigger),
  );
  return {
    ok:
      modelRequests.length > 0 &&
      nativeRequests === 0 &&
      !unmatched.length &&
      !missingTriggers.length,
    nativeRequests,
    completed: completed.length,
    unmatched,
    missingTriggers,
  };
}
