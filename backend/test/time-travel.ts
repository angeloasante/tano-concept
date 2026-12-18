import type { Db } from "../db/pool.js";

/**
 * Moves the test schema's clock forward by pushing every timestamp back. Everything that compares
 * with now(), in SQL or in code, then sees that much time pass, with no clock threaded through.
 */
export async function travel(db: Db, hours: number): Promise<void> {
  await db.query(`DO $$
    DECLARE col record;
    BEGIN
      FOR col IN SELECT table_name, column_name FROM information_schema.columns
                 WHERE table_schema = current_schema() AND data_type = 'timestamp with time zone' LOOP
        EXECUTE format('UPDATE %I SET %I = %I - interval ''${Number(hours)} hours'' WHERE %I IS NOT NULL', col.table_name, col.column_name, col.column_name, col.column_name);
      END LOOP;
    END $$`);
}
