import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createPool, withTransaction, type Db } from "./pool.js";

const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");

export async function migrate(db: Db, schema: string): Promise<string[]> {
  await db.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  return withTransaction(db, async (client) => {
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tano_migrate'))");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const applied = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const newlyApplied: string[] = [];
    for (const name of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
      if (applied.has(name)) continue;
      await client.query(readFileSync(join(MIGRATIONS_DIR, name), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      newlyApplied.push(name);
    }
    return newlyApplied;
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const url = process.env.DIRECT_URL;
  if (!url) throw new Error("DIRECT_URL is not set");
  const schema = process.env.DB_SCHEMA ?? "tano";
  const db = createPool(url, schema, 2);
  const applied = await migrate(db, schema);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Nothing to apply");
  await db.end();
}
