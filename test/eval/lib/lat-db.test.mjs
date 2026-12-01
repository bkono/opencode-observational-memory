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
      CREATE TABLE project(id TEXT PRIMARY KEY, worktree TEXT, time_created INT, time_updated INT, sandboxes TEXT, provider_token TEXT);
      CREATE TABLE session_v2(id TEXT PRIMARY KEY, project_id TEXT, slug TEXT, directory TEXT, version TEXT, time_created INT, time_updated INT);
      CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INT, time_created INT, time_updated INT, data TEXT);
      CREATE TABLE session_part(message_id TEXT, session_id TEXT, ordinal INT, type TEXT, time_created INT, time_updated INT, data TEXT);
      CREATE TABLE instruction_state(session_id TEXT, epoch_start INT, through_seq INT, initial_values TEXT, current_values TEXT);
      CREATE TABLE blob(hash TEXT PRIMARY KEY, mime TEXT, bytes INT, data BLOB, time_created INT);
      CREATE TABLE blob_ref(hash TEXT, session_id TEXT);
      CREATE TABLE credential(value TEXT);
      CREATE TABLE kv(key TEXT, value TEXT);
    `;
    using live = new DatabaseSync(source);
    using copy = new DatabaseSync(target);
    live.exec(schema);
    copy.exec(
      schema.replace("id TEXT PRIMARY KEY, worktree TEXT", "worktree TEXT, id TEXT PRIMARY KEY"),
    );
    live.exec(`
      INSERT INTO credential VALUES ('private fixture credential');
      INSERT INTO kv VALUES ('auth', 'private fixture KV');
      INSERT INTO project VALUES ('p', 'project location', 1, 2, '[]', 'synthetic sentinel');
      INSERT INTO session_v2 VALUES ('new', 'p', 'new', 'project location', 'v', 1, 2), ('old', 'p', 'old', 'project location', 'v', 1, 1);
      INSERT INTO session_message VALUES ('msg-new', 'new', 'assistant', 1, 1, 2, '{}'), ('msg-old', 'old', 'assistant', 1, 1, 1, '{}');
      INSERT INTO session_part VALUES ('msg-new', 'new', 0, 'text', 1, 2, '{}'), ('msg-old', 'old', 0, 'text', 1, 1, '{}');
      INSERT INTO instruction_state VALUES ('new', 1, 2, '{}', '{}'), ('old', 1, 1, '{}', '{}');
      INSERT INTO blob VALUES ('new-blob', 'text/plain', 1, X'41', 1), ('old-blob', 'text/plain', 1, X'42', 1);
      INSERT INTO blob_ref VALUES ('new-blob', 'new'), ('old-blob', 'old');
    `);
    const { copyLatencyHistory } = await import("./lat-db.mjs");
    expect(await copyLatencyHistory(source, target, 1)).toEqual(["new"]);
    expect(copy.prepare("SELECT * FROM credential").all()).toEqual([]);
    expect(copy.prepare("SELECT * FROM kv").all()).toEqual([]);
    expect(copy.prepare("SELECT id, worktree, provider_token FROM project").all()).toEqual([
      { id: "p", worktree: "project location", provider_token: null },
    ]);
    expect(copy.prepare("SELECT id FROM session_message").all()).toEqual([{ id: "msg-new" }]);
    expect(copy.prepare("SELECT hash FROM blob").all()).toEqual([{ hash: "new-blob" }]);
    expect(live.prepare("SELECT count(*) AS n FROM credential").get().n).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
