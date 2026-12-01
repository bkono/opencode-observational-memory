import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { dumpMemory } from "./kv-dump.mjs";

test("dumps only the selected plugin's session records in replay order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-kv-"));
  const dbPath = join(dir, "test.sqlite");
  const payload = { v: 1, at: 1, seen: [], chunkIds: [] };
  const first = { ...payload, seq: 1, kind: "discard" };
  const second = { ...payload, seq: 2, kind: "activation", trigger: "threshold", exempt: [] };
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)");
      const insert = db.prepare("INSERT INTO kv VALUES (?, ?)");
      const namespace = "plugin:006f006d:";
      insert.run(`${namespace}om/v1/target/r/0000000002.aaaa0000`, JSON.stringify(second));
      insert.run(`${namespace}om/v1/target/r/0000000001.aaaa0000`, JSON.stringify(first));
      insert.run(
        `${namespace}om/v1/other/r/0000000003.aaaa0000`,
        JSON.stringify({ ...first, seq: 3 }),
      );
      insert.run(
        `plugin:006d006f:om/v1/target/r/0000000003.aaaa0000`,
        JSON.stringify({ ...first, seq: 3 }),
      );
    } finally {
      db.close();
    }
    const dump = await dumpMemory({ dbPath, pluginID: "om", sessionID: "target" });
    expect(dump.records).toEqual([first, second]);
    expect(dump.snapshot).toMatchObject({ live: [first, second], nextSeq: 3 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
