import { pathToFileURL } from "node:url";

// v2.4.3 history reads messages, parts, blob contents and the instruction epoch.
// session_v2 selects the sample; project is its foreign key.
const history = [
  [
    "project",
    `WHERE src.id IN (SELECT s.project_id FROM live.session_v2 s JOIN sampled ON sampled.id = s.id)`,
  ],
  ["session_v2", "JOIN sampled ON sampled.id = src.id"],
  ["session_message", "JOIN sampled ON sampled.id = src.session_id"],
  ["session_part", "JOIN sampled ON sampled.id = src.session_id"],
  ["instruction_state", "JOIN sampled ON sampled.id = src.session_id"],
  [
    "blob",
    "WHERE src.hash IN (SELECT r.hash FROM live.blob_ref r JOIN sampled ON sampled.id = r.session_id)",
  ],
];
const quote = (name) => `"${name.replaceAll('"', '""')}"`;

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
  const columns = db.prepare("SELECT name FROM pragma_table_info(?, 'main') ORDER BY cid");
  for (const [table, selection] of history) {
    const fields = columns.all(table).map(({ name }) => quote(name));
    const conflict = table === "project" ? "OR IGNORE " : "";
    db.exec(`INSERT ${conflict}INTO main.${quote(table)} (${fields.join(", ")})
      SELECT ${fields.map((field) => `src.${field}`).join(", ")} FROM live.${quote(table)} src ${selection}`);
  }
  db.exec("COMMIT");
  return db
    .prepare("SELECT id FROM sampled ORDER BY rowid")
    .all()
    .map(({ id }) => id);
}
