import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { gradeFailover } from "../grade/g.mjs";
import { writeJson } from "../lib/files.mjs";
import { OPENAI, until } from "../lib/preflight.mjs";
import { startFailingProvider } from "../lib/server.mjs";
import { withEval } from "../lib/session.mjs";

const broken = "omfail/broken";

export default async function runFailover({ out }) {
  const dir = join(out, "lanes", "G");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stub = await startFailingProvider(dir);
  try {
    const grade = await withEval(
      {
        dir,
        model: OPENAI,
        options: { model: broken, failoverFixture: true },
        env: { OM_FIXTURE_KEY: "test-fixture-key" },
        config: {
          providers: {
            omfail: {
              name: "OM deliberate failure",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: stub.baseURL },
              env: ["OM_FIXTURE_KEY"],
              models: {
                broken: {
                  name: "Broken",
                  capabilities: { input: ["text"], output: ["text"] },
                  limit: { context: 128_000, output: 16_000 },
                },
              },
            },
          },
        },
      },
      async (host) => {
        const id = await host.create();
        await host.send(
          id,
          "Call om_fixture with bulk=true and batch=1 exactly once. Then repeat the fact and finish.",
        );
        const trace = () => host.trace().filter(({ sessionID }) => sessionID === id);
        let status;
        await until(async () => {
          status = await host.status(id);
          return (
            status?.lastFallback &&
            trace().some(({ event, record }) => event === "record" && record.kind === "chunk")
          );
        }, 180_000);
        const observed = trace();
        const summary = gradeFailover({ requests: stub.requests(), trace: observed, status });
        const failover = observed.find(({ event }) => event === "failover");
        const grade = { ...summary, servedBy: failover?.servedBy, attempts: failover?.attempts };
        writeJson(dir, "rpc", status);
        writeJson(dir, "grade-g", grade);
        return grade;
      },
    );
    const result = { status: grade.ok ? "passed" : "failed", ...grade };
    writeJson(dir, "summary", result);
    return result;
  } finally {
    await stub.close();
  }
}
