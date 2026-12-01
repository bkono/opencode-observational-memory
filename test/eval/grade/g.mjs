const isAllowed = (model) => /^(?:openai|claude-agent)\/[^/]+$/.test(model ?? "");

export function gradeProviders(events) {
  const calls = events.filter(
    ({ event, kind }) => event === "generate" && (kind === "observe" || kind === "reflect"),
  );
  const disallowed = calls
    .filter(({ model }) => !isAllowed(model))
    .map(({ model }) => model ?? null);
  const kinds = new Set(calls.filter(({ ok }) => ok === true).map(({ kind }) => kind));
  return { ok: kinds.size === 2 && !disallowed.length, calls: calls.length, disallowed };
}

export function gradeFailover({ requests, trace, status, terra = "openai/gpt-6.1-terra#medium" }) {
  const stub500s = requests.filter(
    ({ status, method, path }) =>
      status === 500 && method === "POST" && path === "/v1/chat/completions",
  ).length;
  const traceServed = trace.some(
    ({ event, servedBy }) => event === "failover" && servedBy === terra,
  );
  const chunkServed = trace.some(
    ({ event, record }) => event === "record" && record.kind === "chunk" && record.model === terra,
  );
  const statusServed = status?.lastFallback?.servedBy === terra;
  return {
    ok: requests.length === 3 && stub500s === 3 && traceServed && chunkServed && statusServed,
    stub500s,
    traceServed,
    chunkServed,
    statusServed,
  };
}
