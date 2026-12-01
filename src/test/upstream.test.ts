import { describe, expect, it } from "vitest";
import {
  composeObservationExtractors,
  filterObserverExtractors,
} from "../upstream/built-in-extractors.ts";
import { parseObserverOutput } from "../upstream/observer-agent.ts";
import { parseReflectorOutput } from "../upstream/reflector-agent.ts";
import { truncateObservationsToTokenBudget } from "../upstream/truncate.ts";

describe("vendored observational memory", () => {
  it("B68 parses observations, continuation hints, and the thread title separately", () => {
    const output = `<observations>
Date: Nov 30, 2026
* 🟡 (14:12) Backup completed and the archive passed verification.
* 🔴 (14:10) User asked to restore the archive to a staging database.
</observations>
<current-task>Restore the archive to staging.</current-task>
<suggested-response>Confirm which staging database to use.</suggested-response>
<thread-title>Staging database restore</thread-title>`;
    const extractors = composeObservationExtractors({ threadTitle: true });

    expect(parseObserverOutput(output, extractors)).toMatchObject({
      observations: `Date: Nov 30, 2026
* 🔴 (14:10) User asked to restore the archive to a staging database.
* 🟡 (14:12) Backup completed and the archive passed verification.`,
      currentTask: "Restore the archive to staging.",
      suggestedContinuation: "Confirm which staging database to use.",
      threadTitle: "Staging database restore",
      extractionFailures: [],
    });
  });

  it("B19 drops only continuation-hint extractors for buffered observations", () => {
    const extractors = composeObservationExtractors({ threadTitle: true });
    expect(filterObserverExtractors(extractors, false).map(({ slug }) => slug)).toEqual([
      "current-task",
      "suggested-response",
      "thread-title",
    ]);
    expect(filterObserverExtractors(extractors, true).map(({ slug }) => slug)).toEqual([
      "thread-title",
    ]);
  });

  it("B68 discards degenerate repetition in both parsers", () => {
    const loop = `* 🟡 (14:12) Backup verification is still running and has not yet reported a result.
* 🟡 (14:13) The assistant checked the staging database connection.
* 🟢 (14:14) The database service returned a successful health check.
`;
    const output = `<observations>\n${loop.repeat(30)}</observations>`;

    expect(parseObserverOutput(output)).toMatchObject({ observations: "", degenerate: true });
    expect(parseReflectorOutput(output)).toMatchObject({ observations: "", degenerate: true });
  });

  it("B6 retains old 🔴 and ✅ lines and the recent tail within the observation budget", () => {
    const critical = "* 🔴 User needs an isolated database.";
    const completed = "* ✅ Verified the archive.";
    const tail = ["* 🟡 Restore started.", "* 🟢 Restore in progress."];
    const old = Array.from({ length: 12 }, (_, i) => `* 🟢 Old low-priority detail ${i}`);
    const all = [critical, completed, ...old, ...tail].join("\n");
    const budget = 160;
    const count = (text: string) => text.length;

    const truncated = truncateObservationsToTokenBudget(all, budget, count);

    expect(count(truncated)).toBeLessThanOrEqual(budget);
    expect(truncated.split("\n")).toEqual([
      critical,
      completed,
      "[12 observations truncated here]",
      ...tail,
    ]);
  });
});
