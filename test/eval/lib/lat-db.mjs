import { pathToFileURL } from "node:url";

// opencode v2.4.3 reads session history from these tables.
// project is here only because session_v2.project_id references it.
const history = [
  [
    "project",
    ["id", "worktree", "time_created", "time_updated", "sandboxes"],
    `WHERE src.id IN (SELECT s.project_id FROM live.session_v2 s JOIN sampled ON sampled.id = s.id)`,
  ],
  [
    "session_v2",
    ["id", "project_id", "slug", "directory", "version", "time_created", "time_updated"],
    "JOIN sampled ON sampled.id = src.id",
  ],
  [
    "session_message",
    ["id", "session_id", "type", "seq", "time_created", "time_updated", "data"],
    "JOIN sampled ON sampled.id = src.session_id",
  ],
  [
    "session_part",
    ["message_id", "session_id", "ordinal", "type", "time_created", "time_updated", "data"],
    "JOIN sampled ON sampled.id = src.session_id",
  ],
  [
    "instruction_state",
    ["session_id", "epoch_start", "through_seq", "initial_values", "current_values"],
    "JOIN sampled ON sampled.id = src.session_id",
  ],
  [
    "blob",
    ["hash", "mime", "bytes", "data", "time_created"],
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
  for (const [table, columns, selection] of history) {
    const fields = columns.map(quote);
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
