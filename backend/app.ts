import Fastify from "fastify";
import type { Config } from "./config.js";
import { apiRoutes, type ApiDeps } from "./routes/conversations.js";
import { demoRoutes, type DemoDeps } from "./routes/demo.js";
import { healthRoutes } from "./routes/health.js";
import { voiceRoutes, type VoiceDeps } from "./routes/voice.js";
import { webhookRoutes, type WebhookDeps } from "./routes/webhooks.js";

export function buildApp(config: Pick<Config, "LOG_LEVEL">, api?: ApiDeps, webhook?: WebhookDeps, voice?: VoiceDeps, demo?: DemoDeps) {
  // Behind Railway's proxy, so the visitor's address comes from X-Forwarded-For. The demo's rate limits use it.
  const app = Fastify({ logger: { level: config.LOG_LEVEL }, trustProxy: true });

  app.register(healthRoutes);
  if (api) app.register(apiRoutes(api));
  if (webhook) app.register(webhookRoutes(webhook));
  if (voice) app.register(voiceRoutes(voice));
  if (demo) app.register(demoRoutes(demo));

  return app;
}
