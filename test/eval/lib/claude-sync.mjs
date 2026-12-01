import { readdir, readFile, stat } from "node:fs/promises";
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

export const claudeBoundaries = new Set(["activation", "reflection", "compaction"]);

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
  intervalMs = 50,
}) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
  const key = `${namespace}sessions/${sessionID}${configDir ? `:${configDir}` : ""}`;
  try {
    const read = db.prepare("SELECT value FROM kv WHERE key = ?");
    let previous;
    let since;
    while (!signal.aborted) {
      const value = read.get(key)?.value ?? null;
      const at = performance.timeOrigin + performance.now();
      if (value !== previous) {
        previous = value;
        yield {
          at,
          since,
          record: value === null ? null : recordSchema.parse(JSON.parse(value)),
        };
      }
      since = at;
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

export async function listClaudeTranscripts({
  configDir = join(homedir(), ".claude"),
  ids,
  since,
}) {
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
    const files = (await readdir(directory, { withFileTypes: true })).filter((file) =>
      file.isFile(),
    );
    if (!files.some(({ name }) => wanted.has(name))) continue;
    for (const file of files) {
      const claudeSessionID = wanted.get(file.name);
      const path = join(directory, file.name);
      if (claudeSessionID !== undefined) {
        const { size: bytes } = await stat(path);
        if (bytes) listed.push({ claudeSessionID, bytes });
      } else if (since !== undefined && /^[\da-f-]{36}\.jsonl$/i.test(file.name)) {
        try {
          const info = await stat(path);
          if (info.birthtimeMs < since || !info.size) continue;
          const text = await readFile(path, "utf8");
          if (text.split("\n").some(isCompactionPrompt))
            listed.push({
              claudeSessionID: file.name.slice(0, -6),
              bytes: info.size,
              compaction: true,
            });
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    }
  }
  return listed;
}

function isCompactionPrompt(line) {
  if (
    !line.includes("Do not continue the task or call tools.") ||
    !line.includes("Summarize only what the user and the assistant said and did.")
  )
    return false;
  try {
    return z.object({ type: z.literal("user") }).safeParse(JSON.parse(line)).success;
  } catch {
    return false;
  }
}

export async function captureClaudeCompaction({ configDir, ids, compact }) {
  if (!ids.length) {
    await compact();
    return [];
  }
  const controller = new AbortController();
  const since = Date.now();
  const found = new Map();
  const scan = (async () => {
    while (!controller.signal.aborted) {
      for (const row of await listClaudeTranscripts({ configDir, ids, since })) {
        if (row.compaction) found.set(row.claudeSessionID, row);
      }
      await delay(50, undefined, { signal: controller.signal });
    }
  })().catch((error) => {
    if (error.name !== "AbortError" || !controller.signal.aborted) return error;
  });
  let scanError;
  try {
    await compact();
  } finally {
    controller.abort();
    scanError = await scan;
  }
  if (scanError) throw scanError;
  return [...found.values()];
}
