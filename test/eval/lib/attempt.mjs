import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { readTrace, writeJson } from "./files.mjs";
import { hostLoad } from "./server.mjs";

export function isTransientProvider({ status, type, message } = {}) {
  const detail = `${type ?? ""} ${message ?? ""}`;
  if (
    /auth|signed? in|logged? in|not logged|invalid.?api.?key|quota|insufficient|context.length|billing/i.test(
      detail,
    )
  )
    return false;
  return (
    status === 408 ||
    status === 429 ||
    (status >= 500 && status <= 599) ||
    /overloaded|rate.?limit|\bECONNRESET\b|temporarily unavailable|timed? ?out|upstream unavailable/i.test(
      detail,
    )
  );
}

function lanePath(job) {
  if (job.kind === "LAT") return "lat";
  if (job.kind === "H") return join("h", job.id);
  if (job.kind === "RULE") return join("rule", job.id);
  return join("lanes", job.id);
}

function calls(dir) {
  const models = {};
  const count = (kind, provider) => {
    models[provider] ??= {};
    const current = models[provider];
    current[kind] = (current[kind] ?? 0) + 1;
  };
  for (const { kind, model } of readTrace(dir, "model-requests")) count(kind, model.providerID);
  for (const row of readTrace(dir, "trace")) {
    if (row.event === "generate") count(row.kind, row.model?.split("/")[0] ?? "unknown");
  }
  return models;
}

export async function runAttempts({ job, out, run, retry }) {
  const attempts = [];
  for (let number = 1; number <= 2; number++) {
    const prefix = number === 1 ? "" : join("retries", job.kind, job.id);
    const root = join(out, prefix);
    const evidence = join(prefix, lanePath(job));
    const dir = join(out, evidence);
    const start = hostLoad();
    let result;
    try {
      result = await run(root);
    } catch (error) {
      result = {
        status: "failed",
        reason: String(error),
        providerError: error.providerError,
        productCrash: error.productCrash,
      };
    }
    const transient = isTransientProvider(result.providerError);
    const attempt = {
      ...result,
      number,
      evidence,
      transient,
      callsByProvider: calls(dir),
      load: { start, end: hostLoad() },
    };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJson(dir, "attempt", attempt);
    attempts.push(attempt);
    if (!retry || result.productCrash || !transient || number === 2) break;
    console.log(`Retrying ${job.id} once after a transient provider error`);
  }
  return { ...attempts.at(-1), om: job.om, provider: job.model?.providerID, attempts };
}
