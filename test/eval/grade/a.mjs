import { isDeepStrictEqual } from "node:util";
import { classifyClaudeTransition, claudeBoundaries } from "../lib/claude-sync.mjs";

const strictPrefix = (before, after) =>
  Array.isArray(before) &&
  Array.isArray(after) &&
  before.length < after.length &&
  before.every((item, index) => isDeepStrictEqual(item, after[index]));

const openaiBoundaries = new Set(["activation", "reflection", "day-rollover"]);

function samePostPrefix(before, after) {
  return Boolean(
    before?.systemSha &&
      before?.toolsSha &&
      before.systemSha === after?.systemSha &&
      before.toolsSha === after?.toolsSha &&
      strictPrefix(before.messageHashes, after?.messageHashes),
  );
}

function wirePrefix(before, after) {
  return (
    strictPrefix(before.input.map(wireItem), after.input.map(wireItem)) &&
    isDeepStrictEqual(before.instructions, after.instructions) &&
    isDeepStrictEqual(before.tools, after.tools)
  );
}

function toolArguments(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function wireItem(item) {
  if (item?.type === "message" && item.role === "assistant") {
    return {
      role: item.role,
      phase: item.phase,
      content: item.content?.map((part) =>
        part.type === "output_text" ? { type: part.type, text: part.text } : part,
      ),
    };
  }
  if (item?.type === "function_call") {
    return {
      type: item.type,
      call_id: item.call_id,
      name: item.name,
      arguments: toolArguments(item.arguments),
    };
  }
  if (item?.type === "custom_tool_call") {
    return { type: item.type, call_id: item.call_id, name: item.name, input: item.input };
  }
  if (item?.type === "reasoning") {
    return { type: item.type, summary: item.summary, encrypted_content: item.encrypted_content };
  }
  return item;
}

function cacheRatio(usage) {
  const counts = [usage?.input, usage?.cache?.read, usage?.cache?.write];
  if (!counts.every((count) => Number.isFinite(count) && count >= 0)) return null;
  const total = counts.reduce((sum, count) => sum + count, 0);
  return total ? usage.cache.read / total : null;
}

export function gradeOpenAI(requests) {
  const failures = [];
  const cacheRatios = [];
  let compared = 0;
  let continuations = 0;
  let previousWire;
  for (const [index, { post, wire, boundaries = [], usage }] of requests.entries()) {
    const steady = index > 0 && !boundaries.some((kind) => openaiBoundaries.has(kind));
    const fail = (reason) => failures.push({ index, reason });
    if (!post) fail("context-missing");
    if (steady) {
      compared++;
      if (!samePostPrefix(requests[index - 1].post, post)) fail("context-prefix");
    }
    if (index > 0 && !boundaries.includes("activation")) {
      const ratio = cacheRatio(usage);
      cacheRatios.push({ index, ratio });
      if (ratio === null || ratio < 0.9) fail("cache-read");
    }
    if (!wire?.length) {
      fail("wire-missing");
      previousWire = undefined;
      continue;
    }
    const previousStep = previousWire;
    for (const { transport, body, responseID, output } of wire) {
      const { input, type: _type, previous_response_id: continuationID, ...settings } = body ?? {};
      if (!Array.isArray(input) || !input.length) {
        fail("wire-input");
        previousWire = undefined;
        continue;
      }
      if (continuationID != null) {
        const valid =
          transport === "ws" &&
          typeof continuationID === "string" &&
          continuationID.trim() &&
          previousStep?.responseID === continuationID;
        if (valid) {
          continuations++;
          if (steady && !isDeepStrictEqual(previousStep.settings, settings)) fail("wire-settings");
        } else fail("wire-continuation");
        previousWire = {
          settings,
          full:
            valid && previousStep.full && Array.isArray(previousStep.output)
              ? {
                  ...settings,
                  input: [...previousStep.full.input, ...previousStep.output, ...input],
                }
              : undefined,
          responseID,
          output,
        };
      } else {
        if (steady) {
          if (!previousStep?.full) fail("wire-prefix-unproven");
          else if (!wirePrefix(previousStep.full, body)) fail("wire-prefix");
        }
        previousWire = { settings, full: { ...settings, input }, responseID, output };
      }
    }
  }
  return {
    ok: compared > 0 && failures.length === 0,
    compared,
    continuations,
    cacheRatios,
    failures,
  };
}

export function gradeClaude(samples) {
  const failures = [];
  const ids = new Set();
  let budget = 1;
  let steadyTransitions = 0;
  let unattributable = 0;
  const transitions = [];
  for (const [
    index,
    { record, boundaries = [], budgetBoundaries = boundaries, unattributable: ambiguous },
  ] of samples.entries()) {
    const previous = samples[index - 1]?.record;
    const kind = classifyClaudeTransition(previous, record);
    transitions.push(ambiguous ? "unattributable" : kind);
    const rebases = boundaries.filter((entry) => claudeBoundaries.has(entry)).length;
    budget += budgetBoundaries.filter((entry) => claudeBoundaries.has(entry)).length;
    if (kind === "missing" || !record.history?.length) {
      failures.push({ index, reason: "history-missing" });
      continue;
    }
    ids.add(record.claudeSessionID);
    if (ambiguous) {
      unattributable++;
      continue;
    }
    if (!index) continue;
    if (!rebases) steadyTransitions++;
    if (kind === "fresh-or-changed" && !rebases)
      failures.push({ index, reason: "unexpected-session-change" });
    if (
      kind === "continue-or-catch-up" &&
      !strictPrefix(
        previous.history?.map(({ hash }) => hash),
        record.history.map(({ hash }) => hash),
      )
    ) {
      failures.push({ index, reason: "history-prefix" });
    }
  }
  return {
    ok:
      failures.length || ids.size > budget ? false : unattributable ? null : steadyTransitions > 0,
    distinctIDs: ids.size,
    budget,
    steadyTransitions,
    unattributable,
    transitions,
    failures,
  };
}
