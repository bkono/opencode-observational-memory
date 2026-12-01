import { isDeepStrictEqual } from "node:util";
import { parseRecord } from "../../../src/records.ts";
import { replay } from "../../../src/store.ts";

function checkRewind({ records, rewindSeq, expectedRecords, deletedUnitIds }, failures) {
  const at = records.findIndex(
    (record) => record.seq === rewindSeq && parseRecord(record)?.kind === "rewind",
  );
  if (at < 0 || !isDeepStrictEqual(replay(records.slice(0, at + 1)).live, expectedRecords)) {
    failures.push("revert-records");
  }
  if (at < 0) return;
  if (!Array.isArray(deletedUnitIds)) {
    failures.push("revert-deletions-missing");
    return;
  }
  const deleted = new Set(deletedUnitIds);
  const chunks = new Map();
  for (const [index, record] of records.entries()) {
    if (record.kind === "chunk") chunks.set(record.id, record.unitIds);
    if (index <= at) continue;
    const covered =
      record.kind === "chunk"
        ? record.unitIds
        : record.kind === "reflection"
          ? record.foldedChunkIds.flatMap((id) => chunks.get(id) ?? [])
          : record.kind === "activation" || record.kind === "preparation"
            ? record.chunkIds.flatMap((id) => chunks.get(id) ?? [])
            : [];
    if (covered.some((id) => deleted.has(id))) {
      failures.push("revert-deleted-units");
      break;
    }
  }
}

const sameBlock = (evidence) => evidence?.expectedSha && evidence.blockSha === evidence.expectedSha;

export function revertFailures(revert) {
  const failures = [];
  if (!sameBlock(revert)) failures.push("revert-block");
  if (Array.isArray(revert?.records)) checkRewind(revert, failures);
  else failures.push("revert-records");
  return failures;
}

export function gradeForkRevert({ fork, revert, recall }) {
  const failures = [];
  if (!sameBlock(fork)) failures.push("fork-block");
  if (
    !Array.isArray(fork?.expectedRecords) ||
    !isDeepStrictEqual(fork.replayedRecords, fork.expectedRecords)
  ) {
    failures.push("fork-records");
  }
  failures.push(...revertFailures(revert));
  if (recall?.beforeAnswered !== true) failures.push("before-fact-missing");
  if (recall?.afterAnswered !== false) failures.push("after-fact-not-excluded");
  return { ok: failures.length === 0, failures };
}
