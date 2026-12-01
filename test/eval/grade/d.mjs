import { isDeepStrictEqual } from "node:util";

const toolSet = (tools) => [...new Set(tools)].sort();

export function gradeChildren({ requests, offToolNames, offToolsSha }) {
  const baseline = offToolNames && toolSet(offToolNames);
  const failures = [];
  for (const [index, { pre, post }] of requests.entries()) {
    if (!pre?.sha || pre.sha !== post?.sha) failures.push({ index, reason: "sha" });
    if (
      !offToolsSha ||
      post?.toolsSha !== offToolsSha ||
      !post.toolNames ||
      !baseline ||
      !isDeepStrictEqual(toolSet(post.toolNames), baseline)
    ) {
      failures.push({ index, reason: "tools" });
    }
    if (post?.toolNames?.includes("om_recall")) {
      failures.push({ index, reason: "recall-tool" });
    }
  }
  return { ok: requests.length > 0 && failures.length === 0, requests: requests.length, failures };
}
