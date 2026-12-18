import pg from "pg";

export type Db = pg.Pool;

/**
 * Connects through the session pooler (DIRECT_URL), because the worker holds transactions and
 * sets a search path per connection, which transaction pooling does not support.
 */
export function createPool(connectionString: string, schema: string, max = 8): Db {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`Invalid schema name: ${schema}`);
  const url = new URL(connectionString);
  url.searchParams.delete("sslmode");
  url.searchParams.delete("pgbouncer");
  const options: pg.PoolConfig & { onConnect: (client: pg.ClientBase) => Promise<unknown> } = {
    connectionString: url.toString(),
    max,
    // Encrypted, but the server certificate is not verified. Production should pin Supabase's CA.
    ssl: { rejectUnauthorized: false },
    onConnect: (client) => client.query(`SET search_path TO ${schema}, public`),
  };
  const pool = new pg.Pool(options);
  // Without a listener, one dropped idle connection would crash the whole process.
  pool.on("error", (err) => console.error("Idle database connection failed:", err.message));
  return pool;
}

export async function withTransaction<T>(db: Db, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
