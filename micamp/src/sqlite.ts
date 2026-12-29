import type { Database } from "bun:sqlite";
import { check, type Journal, type Entry } from "./client";
export function sqliteJournal(db: Database): Journal {
  db.exec(
    "CREATE TABLE IF NOT EXISTS micamp_operations (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)",
  );
  const claim = db.prepare(
    "INSERT INTO micamp_operations(key,fingerprint) VALUES (?,?) ON CONFLICT(key) DO NOTHING",
  );
  const read = db.prepare(
    "SELECT fingerprint,result FROM micamp_operations WHERE key=?",
  );
  const finish = db.prepare(
    "UPDATE micamp_operations SET result=? WHERE key=? AND fingerprint=? AND result IS NULL",
  );
  return {
    async claim(k, fp) {
      return claim.run(k, fp).changes === 1;
    },
    async read(k) {
      return read.get(k) as Entry | null;
    },
    async finish(k, fp, r) {
      check(finish.run(r, k, fp).changes === 1, "journal_conflict");
    },
  };
}
