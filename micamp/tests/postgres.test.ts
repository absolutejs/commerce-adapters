import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "bun:test";
import { postgresJournal, journalSchema } from "../src";
test("Postgres arbitrates concurrent claims and prevents replacing completed writes", async () => {
  const db = new PGlite();
  try {
    await db.exec(journalSchema);
    const journal = postgresJournal((s, p) => db.query(s, p));
    expect(
      (
        await Promise.all([
          journal.claim("one", "fp"),
          journal.claim("one", "fp"),
        ])
      ).sort(),
    ).toEqual([false, true]);
    await expect(journal.finish("one", "other", "result")).rejects.toThrow(
      "journal_conflict",
    );
    await journal.finish("one", "fp", "result");
    await expect(journal.finish("one", "fp", "again")).rejects.toThrow(
      "journal_conflict",
    );
    expect(await journal.read("one")).toEqual({
      fingerprint: "fp",
      result: "result",
    });
  } finally {
    await db.close();
  }
}, 30000);
