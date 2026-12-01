import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { pluginNamespace } from "./sqlite.mjs";

const namespace = pluginNamespace("opencode.provider.claude-agent");
const recordSchema = z.object({
  claudeSessionID: z.string(),
  history: z
    .array(z.object({ hash: z.string(), claudeMessageID: z.string().optional() }))
    .optional(),
  interrupted: z.boolean().optional(),
});

export function classifyClaudeTransition(previous, next) {
  if (!next?.claudeSessionID) return "missing";
  if (!previous?.claudeSessionID) return "initial";
  return previous.claudeSessionID === next.claudeSessionID
    ? "continue-or-catch-up"
    : "fresh-or-changed";
}

export async function* pollClaudeRecords({
  dbPath,
  sessionID,
  configDir,
  signal,
  intervalMs = 100,
}) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
  const key = `${namespace}sessions/${sessionID}${configDir ? `:${configDir}` : ""}`;
  try {
    const read = db.prepare("SELECT value FROM kv WHERE key = ?");
    let previous;
    while (!signal.aborted) {
      const value = read.get(key)?.value ?? null;
      if (value !== previous) {
        previous = value;
        yield {
          at: Date.now(),
          record: value === null ? null : recordSchema.parse(JSON.parse(value)),
        };
      }
      try {
        await delay(intervalMs, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  } finally {
    db.close();
  }
}

export async function listClaudeTranscripts({ configDir = join(homedir(), ".claude"), ids }) {
  const projects = join(configDir, "projects");
  const wanted = new Map(ids.map((id) => [`${id}.jsonl`, id]));
  const listed = [];
  let folders;
  try {
    folders = await readdir(projects, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return listed;
    throw error;
  }
  for (const folder of folders.filter((entry) => entry.isDirectory())) {
    const directory = join(projects, folder.name);
    for (const file of await readdir(directory, { withFileTypes: true })) {
      const claudeSessionID = wanted.get(file.name);
      if (!file.isFile() || claudeSessionID === undefined) continue;
      const { size: bytes } = await stat(join(directory, file.name));
      if (bytes) listed.push({ claudeSessionID, bytes });
    }
  }
  return listed;
}
