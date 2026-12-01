import { expect, test } from "vitest";
import { gradeFailover, gradeProviders } from "./g.mjs";

const terra = "openai/gpt-6.1-terra#medium";

test("permits only the subscription providers for LT observation and reflection", () => {
  const events = [
    { event: "generate", kind: "observe", ok: true, model: terra },
    { event: "generate", kind: "reflect", ok: true, model: "claude-agent/haiku" },
  ];
  expect(gradeProviders(events)).toEqual({ ok: true, calls: 2, disallowed: [] });
  const zen = { event: "generate", kind: "observe", ok: false, model: "opencode/model" };
  expect(gradeProviders([...events, zen])).toEqual({
    ok: false,
    calls: 3,
    disallowed: ["opencode/model"],
  });
  expect(gradeProviders(events.slice(0, 1)).ok).toBe(false);
});

test("requires three failed requests and consistent failover evidence from trace, chunk, and status", () => {
  const trace = [
    { event: "failover", servedBy: terra },
    { event: "record", record: { kind: "chunk", model: terra } },
  ];
  const requests = Array.from({ length: 3 }, () => ({
    status: 500,
    method: "POST",
    path: "/v1/chat/completions",
  }));
  const status = { lastFallback: { servedBy: terra } };
  expect(gradeFailover({ requests, trace, status }).ok).toBe(true);
  expect(gradeFailover({ requests: requests.slice(1), trace, status }).ok).toBe(false);
  expect(gradeFailover({ requests, trace, status: {} })).toMatchObject({
    ok: false,
    statusServed: false,
  });
});
