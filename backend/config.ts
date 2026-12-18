import { z } from "zod";

const envSchema = z.object({
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  OPENROUTER_API_KEY: z.string().min(1).optional(),
  DIRECT_URL: z.url().optional(),
  DB_SCHEMA: z.string().default("tano"),
  API_KEY: z.string().min(16).optional(),
  ENABLE_FAULT_INJECTION: z.stringbool().default(false),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  MAIL_TRANSPORT: z.enum(["simulated", "sendcomms"]).default("simulated"),
  SENDCOMMS_AGENT_TOKEN: z.string().min(1).optional(),
  MAIL_ALLOWED_RECIPIENTS: z.string().optional(),
  MAIL_POLL_MS: z.coerce.number().int().min(1000).default(5000),
  SENDCOMMS_WEBHOOK_SECRET: z.string().min(16).optional(),
  VAPI_PRIVATE_KEY: z.string().min(1).optional(),
  VAPI_PHONE_NUMBER_ID: z.string().min(1).optional(),
  PUBLIC_URL: z.url().optional(),
  VOICE_ALLOWED_PREFIXES: z.string().default("+44"),
  VOICE_HEDGE_MS: z.coerce.number().int().min(50).default(500),
  // The public demo has no login, so these cap what anyone with the link can spend.
  DEMO_ENABLED: z.stringbool().default(true),
  DEMO_DAILY_BUDGET_USD: z.coerce.number().min(0).default(5),
  DEMO_MAX_CALLS_PER_DAY: z.coerce.number().int().min(0).default(10),
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return envSchema.parse(env);
}
