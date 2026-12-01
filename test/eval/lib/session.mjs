import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OM_RPC } from "../../../src/rpc.ts";
import { readTrace, writeJson } from "./files.mjs";
import { modelName, until } from "./preflight.mjs";
import { archiveSession, databasePath, evalConfig, startServer, waitForIdle } from "./server.mjs";

const plugin = fileURLToPath(new URL("../plugin", import.meta.url));
const captureIDs = ["opencode-om.eval.capture-pre", OM_RPC.id, "opencode-om.eval.capture-post"];
const permitted = (action) => ({ action, resource: "*", effect: "allow" });

export async function readMessages(api, id) {
  const messages = [];
  let cursor;
  do {
    const query = new URLSearchParams({
      limit: "200",
      ...(cursor ? { cursor } : { order: "asc" }),
    });
    const page = await api("GET", `/api/session/${id}/message?${query}`, undefined, {
      envelope: true,
    });
    messages.push(...page.data);
    assert.ok(!cursor || page.cursor?.next !== cursor, "Repeated message page cursor");
    cursor = page.cursor?.next;
  } while (cursor);
  return messages;
}

export async function withEval(
  { dir, model, om = "on", seed, options = {}, config: extra = {}, env = {} },
  run,
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  dir = realpathSync(dir);
  const project = join(dir, "project");
  const config = join(dir, "config");
  const off = join(dir, "off");
  for (const path of [project, config, off]) mkdirSync(path, { mode: 0o700 });
  if (seed) writeJson(dir, "seed", seed);
  writeJson(
    config,
    "opencode",
    evalConfig({
      om: { package: plugin, options },
      config: {
        model: modelName(model),
        snapshots: false,
        warming: false,
        tool_output: { max_bytes: 80_000, max_lines: 1_000 },
        permissions: ["om_fixture", "om_recall", "subagent"].map(permitted),
        ...extra,
      },
    }),
  );
  const { api, stop } = await startServer({
    dir,
    project,
    config,
    env: {
      ...env,
      OPENCODE_DB: databasePath(),
      OPENCODE_OM_EVAL_CAPTURE_DIR: dir,
      OPENCODE_OM_EVAL_SEED: seed ? join(dir, "seed.json") : undefined,
      OPENCODE_OM_DISABLE: om === "off" ? "1" : undefined,
    },
  });
  const locate = new URLSearchParams({ "location[directory]": project });
  const owned = new Set();
  const own = async ({ id }) => {
    owned.add(id);
    await archiveSession(api, id);
    return id;
  };
  const trace = (name = "trace") => readTrace(dir, name);
  try {
    const plugins = await until(async () => {
      const configured = await api("GET", `/api/plugin?${locate}`);
      const current = captureIDs.map((id) => configured.find((item) => item.id === id));
      const error = current.find((item) => item?.state.status === "error");
      if (error) throw new Error(`Plugin ${error.id} failed: ${JSON.stringify(error.state)}`);
      return current.every((item) => item?.state.status === "active") && current;
    }, 45_000);
    assert.ok(plugins, "Eval capture and OM plugins did not activate");
    writeJson(dir, "plugins", plugins);
    return await run({
      api,
      dir,
      project,
      trace,
      messages: (id) => readMessages(api, id),
      create: (overrides = {}) =>
        api("POST", "/api/session", {
          title: "Observational Memory phase 7 eval",
          agent: "build",
          model,
          location: { directory: project },
          ...overrides,
        }).then(own),
      fork: (id, before) =>
        api("POST", `/api/session/${id}/fork`, before ? { before } : {}).then(own),
      markOff: (id) => writeFileSync(join(off, id), "", { mode: 0o600 }),
      async send(id, text, expected = model) {
        const admission = await api("POST", `/api/session/${id}/prompt`, { text });
        await archiveSession(api, id);
        const settled = await waitForIdle(api, id);
        if (settled.outcome !== "succeeded") {
          const rows = await readMessages(api, id);
          const start = rows.findLastIndex(({ id }) => id === admission.id);
          const providerError =
            start === -1
              ? undefined
              : rows.slice(start).findLast(({ type, error }) => type === "assistant" && error)
                  ?.error;
          throw Object.assign(
            new Error(
              `Primary ${modelName(expected)} ${settled.outcome}${providerError ? `: ${providerError.message}` : ""}`,
            ),
            { providerError },
          );
        }
        assert.equal(modelName(settled.model), modelName(expected));
        assert.ok(settled.time.archived, "Eval session was unarchived");
        return admission.id;
      },
      async status(id) {
        const result = await api("POST", `/api/rpc/${OM_RPC.id}/status?${locate}`, {
          input: { sessionID: id },
        });
        return OM_RPC.methods.status.output.parse(result.output);
      },
    });
  } finally {
    try {
      for (const { sessionID } of trace("context-pre")) {
        if (owned.has(sessionID)) continue;
        const info = await api("GET", `/api/session/${sessionID}`);
        if (owned.has(info.parentID)) owned.add(sessionID);
      }
      for (const id of owned) await archiveSession(api, id);
    } finally {
      await stop();
    }
  }
}
