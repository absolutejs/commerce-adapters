import { check, type Journal } from "./client";
// The caller supplies a dedicated autocommit query function, never an outer checkout transaction.
export type Query = (
  sql: string,
  params: string[],
) => Promise<{ rows: Record<string, unknown>[] }>;
export const journalSchema =
  "CREATE TABLE IF NOT EXISTS commerce_micamp_operations (key text PRIMARY KEY, fingerprint text NOT NULL, result text, created_at timestamptz NOT NULL DEFAULT now())";
export function postgresJournal(query: Query): Journal {
  return {
    async claim(key, fp) {
      const r = await query(
        "INSERT INTO commerce_micamp_operations(key,fingerprint) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING RETURNING key",
        [key, fp],
      );
      return r.rows.length === 1;
    },
    async read(key) {
      const [r] = (
        await query(
          "SELECT fingerprint,result FROM commerce_micamp_operations WHERE key=$1",
          [key],
        )
      ).rows;
      if (!r) return null;
      check(
        typeof r.fingerprint === "string" &&
          (r.result === null || typeof r.result === "string"),
        "journal_corrupt",
      );
      return { fingerprint: r.fingerprint, result: r.result };
    },
    async finish(key, fp, result) {
      const r = await query(
        "UPDATE commerce_micamp_operations SET result=$3 WHERE key=$1 AND fingerprint=$2 AND result IS NULL RETURNING key",
        [key, fp, result],
      );
      check(r.rows.length === 1, "journal_conflict");
    },
  };
}
