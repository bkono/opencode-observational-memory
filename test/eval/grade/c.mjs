export function gradeCompaction({
  modelRequests,
  checkpoints,
  trace,
  wire = [],
  deltas = [],
  claudeBranches = [],
  deltaCaptureOk = true,
}) {
  const sendEvidence = {
    wire: wire.filter(({ kind }) => kind === "compaction").length,
    delta: deltas.filter(({ type }) => type === "session.compaction.delta").length,
    usage: checkpoints.filter(({ tokens, cost }) => tokens !== undefined || cost > 0).length,
    claudeBranch: claudeBranches.length,
  };
  const summarizerSends = Math.max(
    sendEvidence.wire,
    Number(sendEvidence.delta > 0),
    sendEvidence.usage,
    sendEvidence.claudeBranch,
  );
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
      deltaCaptureOk &&
      summarizerSends === 0 &&
      !unmatched.length &&
      !missingTriggers.length,
    summarizerSends,
    sendEvidence,
    ...(deltaCaptureOk ? {} : { deltaCaptureOk }),
    completed: completed.length,
    unmatched,
    missingTriggers,
    providerSwitchFired: checkpoints.some(({ trigger }) => trigger === "provider-switch"),
  };
}
