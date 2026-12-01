import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gradeLatency } from "../grade/latency.mjs";
import { writeJson } from "../lib/files.mjs";
import { until } from "../lib/preflight.mjs";
import { databasePath, startServer } from "../lib/server.mjs";

const plugin = fileURLToPath(new URL("../plugin/lat", import.meta.url));
const pluginID = "opencode-om.eval.row-facts";
const MiB = 1024 ** 2;

async function recentIDs(copy, limit) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(copy, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT id FROM session_v2 s WHERE EXISTS (SELECT 1 FROM session_message m WHERE m.session_id = s.id) ORDER BY s.time_updated DESC LIMIT ?",
      )
      .all(limit)
      .map(({ id }) => id);
  } finally {
    db.close();
  }
}

async function seedAttachments(copy, sessionID) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(copy, { timeout: 1_000 });
  try {
    const write = db.prepare(
      "INSERT INTO session_message(id, session_id, seq, type, time_created, time_updated, data) VALUES (?, ?, ?, 'user', ?, ?, ?)",
    );
    const data = Buffer.alloc(2 * MiB, 97).toString("base64");
    const at = Date.now();
    db.exec("BEGIN");
    for (let index = 0; index < 32; index++) {
      const created = at + index;
      const row = {
        time: { created },
        text: "Eval attachment",
        files: [{ data, mime: "text/plain", source: { type: "inline" } }],
      };
      write.run(`msg_${randomUUID()}`, sessionID, index + 1, created, created, JSON.stringify(row));
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

export default async function runLatency({ out, job }) {
  const dir = join(out, "lat");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const scratch = join(realpathSync(dir), "scratch");
  const config = join(scratch, "config");
  const project = join(scratch, "project");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  mkdirSync(project, { mode: 0o700 });
  const copy = join(scratch, "copy.sqlite");
  const synthetic = [];
  const actual = [];
  let host;
  let failure;
  let useSynthetic = false;
  try {
    execFileSync("sqlite3", [
      "-readonly",
      databasePath(),
      `.backup "${copy.replaceAll('"', '\\"')}"`,
    ]);
    chmodSync(copy, 0o600);
    const ids = await recentIDs(copy, job.smoke ? 1 : 200);
    if (!ids.length) throw new Error("The private DB copy has no sessions to measure");
    writeJson(config, "opencode", {
      plugins: [{ package: plugin }],
      snapshots: false,
      warming: false,
    });
    host = await startServer({
      dir: scratch,
      project,
      config,
      env: { OPENCODE_DB: copy, XDG_DATA_HOME: join(scratch, "data") },
    });
    const locate = new URLSearchParams({ "location[directory]": project });
    const registered = await until(async () => {
      const plugins = await host.api("GET", `/api/plugin?${locate}`);
      return plugins.some(({ id, state }) => id === pluginID && state.status === "active");
    }, 30_000);
    if (!registered) throw new Error("Latency probe plugin did not register");
    const measure = async (sessionID) => {
      const { output } = await host.api("POST", `/api/rpc/${pluginID}/measure?${locate}`, {
        input: { sessionID },
      });
      return output;
    };
    let large = 0;
    for (const id of ids) {
      for (let repeat = 0; repeat < (job.smoke ? 1 : 5); repeat++) {
        const sample = await measure(id);
        actual.push(sample);
        if (!repeat && sample.attachmentBytes > MiB) large++;
      }
    }
    useSynthetic = !job.smoke && large < 5;
    if (useSynthetic) {
      const { id } = await host.api("POST", "/api/session", {
        title: "Synthetic latency attachments",
        location: { directory: project },
      });
      await seedAttachments(copy, id);
      for (let repeat = 0; repeat < 5; repeat++) synthetic.push(await measure(id));
      if (
        synthetic.some(
          ({ attachments, attachmentBytes }) => attachments !== 32 || attachmentBytes !== 64 * MiB,
        )
      ) {
        throw new Error("Latency probe did not read the synthetic attachments");
      }
    }
  } catch (error) {
    failure =
      error instanceof Error && error.status
        ? `Latency API returned HTTP ${error.status}`
        : "Latency setup or measurement failed";
  } finally {
    try {
      await host?.stop();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  const method = "plugin session.context";
  const grade = gradeLatency(actual);
  const syntheticGrade = synthetic.length ? gradeLatency(synthetic) : undefined;
  const decisionArm = job.smoke || failure ? null : useSynthetic ? "synthetic" : "real";
  const needsRowEvents =
    decisionArm === "synthetic"
      ? syntheticGrade.needsRowEvents
      : decisionArm === "real"
        ? grade.needsRowEvents
        : null;
  writeJson(dir, "samples", { method, actual, synthetic });
  writeJson(dir, "grade-lat", {
    method,
    grade,
    synthetic: syntheticGrade,
    decisionArm,
    needsRowEvents,
    failure,
  });
  const ok =
    !failure && grade.samples > 0 && grade.rejected === 0 && (!job.smoke || actual[0].rows > 0);
  return {
    status: ok ? "passed" : "failed",
    method,
    ...grade,
    decisionArm,
    needsRowEvents,
    point: job.smoke ? actual[0] : undefined,
    synthetic: syntheticGrade,
    reason: failure,
  };
}
