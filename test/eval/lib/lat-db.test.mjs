import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";

test("copies only sampled context data and never writes credentials or KV", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-lat-db-"));
  try {
    const source = join(dir, "source.sqlite");
    const target = join(dir, "target.sqlite");
    const schema = `
      CREATE TABLE project(id TEXT PRIMARY KEY, location TEXT);
      CREATE TABLE session_v2(id TEXT PRIMARY KEY, project_id TEXT, time_updated INT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT);
      CREATE TABLE session_part(session_id TEXT);
      CREATE TABLE instruction_state(session_id TEXT);
      CREATE TABLE blob(hash TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE blob_ref(hash TEXT, session_id TEXT);
      CREATE TABLE credential(value TEXT);
      CREATE TABLE kv(key TEXT, value TEXT);
    `;
    using live = new DatabaseSync(source);
    using copy = new DatabaseSync(target);
    live.exec(schema);
    copy.exec(
      schema.replace("id TEXT PRIMARY KEY, location TEXT", "location TEXT, id TEXT PRIMARY KEY"),
    );
    live.exec(`
      INSERT INTO credential VALUES ('private fixture credential');
      INSERT INTO kv VALUES ('auth', 'private fixture KV');
      INSERT INTO project VALUES ('p', 'project location');
      INSERT INTO session_v2 VALUES ('new', 'p', 2), ('old', 'p', 1);
      INSERT INTO session_message VALUES ('msg-new', 'new'), ('msg-old', 'old');
      INSERT INTO session_part VALUES ('new'), ('old');
      INSERT INTO instruction_state VALUES ('new'), ('old');
      INSERT INTO blob VALUES ('new-blob', X'41'), ('old-blob', X'42');
      INSERT INTO blob_ref VALUES ('new-blob', 'new'), ('old-blob', 'old');
    `);
    const { copyLatencyHistory } = await import("./lat-db.mjs");
    expect(await copyLatencyHistory(source, target, 1)).toEqual(["new"]);
    expect(copy.prepare("SELECT * FROM credential").all()).toEqual([]);
    expect(copy.prepare("SELECT * FROM kv").all()).toEqual([]);
    expect(copy.prepare("SELECT id, location FROM project").all()).toEqual([
      { id: "p", location: "project location" },
    ]);
    expect(copy.prepare("SELECT id FROM session_message").all()).toEqual([{ id: "msg-new" }]);
    expect(copy.prepare("SELECT hash FROM blob").all()).toEqual([{ hash: "new-blob" }]);
    expect(live.prepare("SELECT count(*) AS n FROM credential").get().n).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
