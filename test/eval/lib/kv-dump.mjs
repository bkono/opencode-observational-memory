import { replay } from "../../../src/store.ts";
import { pluginNamespace } from "./sqlite.mjs";

export async function dumpMemory({ dbPath, pluginID, sessionID }) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
  const prefix = `${pluginNamespace(pluginID)}om/v1/${sessionID}/r`;
  try {
    const rows = db.prepare("SELECT value FROM kv WHERE key >= ? AND key < ? ORDER BY key");
    const records = rows.all(`${prefix}/`, `${prefix}0`).map(({ value }) => JSON.parse(value));
    return { records, snapshot: replay(records) };
  } finally {
    db.close();
  }
}
