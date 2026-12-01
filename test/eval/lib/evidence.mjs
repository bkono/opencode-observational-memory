const key = ({ sessionID, call }) => `${sessionID}:${call}`;
const attemptKey = (row) => `${key(row)}:${row.attempt}`;

export function contextPairs(pre, post, sessionID) {
  const left = new Map(
    pre.filter((row) => row.sessionID === sessionID).map((row) => [key(row), row]),
  );
  const right = new Map(
    post.filter((row) => row.sessionID === sessionID).map((row) => [key(row), row]),
  );
  return [...new Set([...left.keys(), ...right.keys()])]
    .map((id) => ({ pre: left.get(id), post: right.get(id) }))
    .sort((a, b) => (a.pre ?? a.post).call - (b.pre ?? b.post).call);
}

export const sameOffContext = (pairs) =>
  pairs.length > 0 &&
  pairs.every(
    ({ pre, post }) =>
      pre?.sha &&
      pre.sha === post?.sha &&
      pre.toolsSha === post.toolsSha &&
      !post.toolNames.includes("om_recall"),
  );

export function turnRows(rows, promptID) {
  const start = rows.findIndex(({ id }) => id === promptID);
  if (start === -1) throw new Error("The admitted prompt is missing from the transcript");
  const end = rows.findIndex(({ type }, index) => index > start && type === "user");
  return rows.slice(start, end === -1 ? undefined : end);
}

export const finalText = (rows) =>
  rows
    .findLast(({ type }) => type === "assistant")
    ?.content.filter(({ type }) => type === "text")
    .map(({ text }) => text)
    .join("\n")
    .trim() ?? "";

export const toolCalls = (rows) =>
  rows.flatMap(({ type, content, id: step }) =>
    type === "assistant"
      ? content
          .filter(({ type }) => type === "tool")
          .map(({ name, id, state }) => ({
            name,
            id,
            step,
            input: state.input,
            status: state.status,
            ...(name === "om_recall" && state.status === "completed" && state.content
              ? {
                  output: state.content
                    .filter(({ type }) => type === "text")
                    .map(({ text }) => text)
                    .join("\n"),
                }
              : {}),
          }))
      : [],
  );

export function recordChanges(trace, sessionID) {
  return trace
    .filter((row) => row.sessionID === sessionID && row.event === "record")
    .map((row) => ({
      at: row.at,
      call: row.call,
      kind: row.record.kind,
      record: row.record,
    }));
}

function crossed(changes, before, after) {
  const boundaries = changes.filter(({ at }) => at > before && at <= after).map(({ kind }) => kind);
  if (new Date(before).toISOString().slice(0, 10) !== new Date(after).toISOString().slice(0, 10)) {
    boundaries.push("day-rollover");
  }
  return boundaries;
}

export function joinOpenAI({ sessionID, post, requests, wire, received, rows, changes }) {
  const primary = (row) =>
    row.sessionID === sessionID && row.kind === "primary" && row.model.providerID === "openai";
  const posts = new Map(post.map((row) => [key(row), row]));
  const sent = new Map();
  const replies = new Map();
  for (const { body, ...row } of received.filter(primary)) {
    const response = replies.get(attemptKey(row)) ?? { done: new Map() };
    if (body.type === "response.output_item.done" && body.item)
      response.done.set(body.item.id, body.item);
    if (body.type === "response.completed") {
      response.responseID = body.response?.id;
      response.output = body.response?.output?.length
        ? body.response.output.map((item) => response.done.get(item.id) ?? item)
        : [...response.done.values()];
    }
    replies.set(attemptKey(row), response);
  }
  for (const row of wire.filter(primary)) {
    const attempts = sent.get(key(row)) ?? [];
    const response = replies.get(attemptKey(row));
    attempts.push({
      transport: row.transport,
      body: row.body,
      responseID: response?.responseID,
      output: response?.output,
    });
    sent.set(key(row), attempts);
  }
  const steps = [...new Map(requests.filter(primary).map((row) => [key(row), row])).values()];
  const usage = rows.filter((row) => row.type === "assistant" && row.model.providerID === "openai");
  return steps.map((step, index) => {
    const output = posts.get(key(step));
    const before = steps[index - 1];
    return {
      post: output,
      wire: sent.get(key(step)),
      usage: steps.length === usage.length ? usage[index]?.tokens : undefined,
      boundaries: before
        ? crossed(changes, posts.get(key(before))?.at ?? before.at, output?.at ?? step.at)
        : [],
    };
  });
}

export function joinClaude({ samples, changes, rows, primary }) {
  const timeline = [
    ...changes,
    ...rows
      .filter(({ type, status }) => type === "compaction" && status === "completed")
      .map(({ time }) => ({ kind: "compaction", at: time.created })),
  ];
  const present = samples.filter(({ record }) => record !== null);
  const requests = primary.toSorted((a, b) => a.at - b.at);
  let previousRequest = -1;
  return present.map((sample, index) => {
    const request = requests.findLastIndex(({ at }) => at <= sample.at);
    const start = requests[request]?.at;
    const previous = present[index - 1];
    const since = sample.since ?? previous?.at;
    const changed = previous && previous.record.claudeSessionID !== sample.record.claudeSessionID;
    const budgetBoundaries =
      index && request > previousRequest && previousRequest >= 0
        ? crossed(timeline, requests[previousRequest].at, start)
        : [];
    const boundaries =
      changed && request > 0
        ? crossed(timeline, requests[request - 1].at, start)
        : budgetBoundaries;
    const unattributable = Boolean(
      changed &&
        (request < 1 ||
          since <= start ||
          requests[request - 1].at === start ||
          crossed(timeline, start, sample.at).some((kind) => claudeBoundaries.has(kind))),
    );
    previousRequest = request;
    return {
      record: sample.record,
      boundaries,
      budgetBoundaries,
      requestCall: requests[request]?.call,
      unattributable,
    };
  });
}

export function gradeCheckpointRows(rows, sessionID, switchedAt = Infinity) {
  return rows
    .filter(({ type }) => type === "compaction")
    .map((row) => ({
      ...row,
      sessionID,
      trigger:
        row.reason === "manual"
          ? "manual"
          : row.time.created >= switchedAt
            ? "provider-switch"
            : "auto",
    }));
}

import { claudeBoundaries } from "./claude-sync.mjs";
