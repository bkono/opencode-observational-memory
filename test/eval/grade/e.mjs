import { isDeepStrictEqual } from "node:util";

export function gradeForkRevert({ fork, revert, recall }) {
  const failures = [];
  for (const [operation, evidence] of Object.entries({ fork, revert })) {
    if (!evidence?.expectedSha || evidence.blockSha !== evidence.expectedSha)
      failures.push(`${operation}-block`);
    if (
      !Array.isArray(evidence?.expectedRecords) ||
      !isDeepStrictEqual(evidence.replayedRecords, evidence.expectedRecords)
    ) {
      failures.push(`${operation}-records`);
    }
  }
  if (recall?.beforeAnswered !== true) failures.push("before-fact-missing");
  if (recall?.afterAnswered !== false) failures.push("after-fact-not-excluded");
  return { ok: failures.length === 0, failures };
}
