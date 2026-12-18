import { defineConfig } from "vitest/config";

export default defineConfig({
  // Supabase's session pooler allows 15 clients across everything using the database, including a
  // deployed server, so integration test files take turns rather than adding up.
  // Tests reach a database in Paris from wherever they run, so a slow round trip shouldn't fail one.
  test: { fileParallelism: false, testTimeout: 15_000 },
});
