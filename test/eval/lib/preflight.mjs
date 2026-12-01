import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeJson } from "./files.mjs";
import { databasePath, startServer } from "./server.mjs";

export const OPENAI = { providerID: "openai", id: "gpt-6.1-sol" };
export const TERRA = { providerID: "openai", id: "gpt-6.1-terra", variant: "medium" };
export const CLAUDE = { providerID: "claude-agent", id: "opus" };
export const HAIKU = { providerID: "claude-agent", id: "haiku" };
export const modelName = ({ providerID, id }) => `${providerID}/${id}`;
export const MODELS = [OPENAI, TERRA, CLAUDE, HAIKU];

export async function until(check, timeoutMs, intervalMs = 250) {
  const deadline = performance.now() + timeoutMs;
  do {
    const value = await check();
    if (value) return value;
    await delay(intervalMs);
  } while (performance.now() < deadline);
}

export function classifyWarmError(error) {
  if (
    error.status === 401 ||
    /not (?:logged|signed) in|sign in|log in|unauthenticated|authentication required|oauth token (?:expired|revoked)|not authenticated/i.test(
      error.message,
    )
  ) {
    return "signed-out";
  }
  return "generation-failed";
}

export async function warmModels(api, models = MODELS) {
  const warmed = [];
  for (const model of models) {
    const start = performance.now();
    try {
      const result = await api("POST", "/api/experimental/generate/text", {
        prompt: "Reply with OK only.",
        model,
      });
      if (!result?.text?.trim()) throw new Error("Generation returned no text");
      warmed.push({ model: modelName(model), ok: true, ms: performance.now() - start });
    } catch (error) {
      return {
        warmed,
        failure: {
          model: modelName(model),
          provider: model.providerID,
          status: classifyWarmError(error),
          detail: error.message,
        },
      };
    }
  }
  return { warmed };
}

export async function runPreflight(out, { versionOnly = false } = {}) {
  const result = { ok: false, scope: versionOnly ? "version-only" : "full" };
  let host;
  try {
    result.version = execFileSync("opencode", ["--version"], { encoding: "utf8" }).trim();
    if (result.version !== "opencode v2.4.3")
      throw new Error(`Expected opencode v2.4.3, got ${result.version}`);
    if (versionOnly) {
      result.ok = true;
      return result;
    }
    const dir = join(out, "preflight");
    const config = join(dir, "config");
    mkdirSync(config, { recursive: true, mode: 0o700 });
    writeJson(config, "opencode", { model: modelName(OPENAI), snapshots: false, warming: false });
    host = await startServer({ dir, config, project: dir, env: { OPENCODE_DB: databasePath() } });
    const locate = new URLSearchParams({ "location[directory]": config });
    const catalog = new Set();
    const missing = () => MODELS.filter((model) => !catalog.has(modelName(model)));
    await until(
      async () => {
        const models = await host.api("GET", `/api/model?${locate}`);
        catalog.clear();
        for (const model of models) if (model.enabled) catalog.add(modelName(model));
        return missing().length === 0;
      },
      30_000,
      500,
    );
    result.catalog = {
      ready: MODELS.filter((model) => catalog.has(modelName(model))).map(modelName),
      missing: missing().map(modelName),
    };
    if (result.catalog.missing.length) {
      result.failure = { status: "catalog-not-ready", models: result.catalog.missing };
    } else {
      Object.assign(result, await warmModels(host.api));
      result.ok = !result.failure;
    }
  } catch (error) {
    result.failure = { status: "preflight-failed", detail: error.message };
  } finally {
    await host?.stop();
    writeJson(out, "preflight", result);
  }
  return result;
}
