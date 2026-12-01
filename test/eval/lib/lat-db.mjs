import { pathToFileURL } from "node:url";

export async function copyLatencyHistory(source, target, limit) {
  const { DatabaseSync } = await import("node:sqlite");
  using db = new DatabaseSync(target, { timeout: 1_000 });
  const uri = pathToFileURL(source);
  uri.searchParams.set("mode", "ro");
  db.prepare("ATTACH DATABASE ? AS live").run(uri.href);
  db.exec("BEGIN; CREATE TEMP TABLE sampled (id TEXT PRIMARY KEY)");
  db.prepare(`
    INSERT INTO sampled
    SELECT id FROM live.session_v2 s
    WHERE EXISTS (SELECT 1 FROM live.session_message m WHERE m.session_id = s.id)
    ORDER BY s.time_updated DESC, s.id LIMIT ?
  `).run(limit);
  // v2.4.3 history reads message rows, their parts and blob contents, and the instruction epoch.
  db.exec(`
    INSERT OR IGNORE INTO main.project
      SELECT p.* FROM live.project p WHERE p.id IN (
        SELECT s.project_id FROM live.session_v2 s JOIN sampled ON sampled.id = s.id
      );
    INSERT INTO main.session_v2 SELECT s.* FROM live.session_v2 s JOIN sampled ON sampled.id = s.id;
    INSERT INTO main.session_message SELECT m.* FROM live.session_message m JOIN sampled ON sampled.id = m.session_id;
    INSERT INTO main.session_part SELECT p.* FROM live.session_part p JOIN sampled ON sampled.id = p.session_id;
    INSERT INTO main.instruction_state SELECT i.* FROM live.instruction_state i JOIN sampled ON sampled.id = i.session_id;
    INSERT INTO main.blob SELECT b.* FROM live.blob b WHERE b.hash IN (
      SELECT r.hash FROM live.blob_ref r JOIN sampled ON sampled.id = r.session_id
    );
    COMMIT;
  `);
  return db
    .prepare("SELECT id FROM sampled ORDER BY rowid")
    .all()
    .map(({ id }) => id);
}
