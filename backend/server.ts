import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { FaultInjectingProvider } from "./llm/faults.js";
import { DEFAULT_CHAINS, MODEL_HOSTS, VOICE_CANDIDATES } from "./llm/models.js";
import { OpenRouterProvider } from "./llm/openrouter.js";
import { ModelRouter } from "./llm/router.js";
import { openRouterStream } from "./llm/stream.js";
import { MailPoller, runMailPoller } from "./worker/inbox.js";
import { runLifecycle } from "./worker/lifecycle.js";
import { runSummaries } from "./worker/memory.js";
import { DeferredMailTransport, SimulatedMailTransport, type MailTransport } from "./worker/mail.js";
import { SendCommsClient, SendCommsMailTransport } from "./worker/sendcomms.js";
import { recordEvent } from "./worker/store.js";
import { runVoiceCaller, vapiClient, VoiceCaller } from "./worker/vapi.js";
import { ConversationWorker, runWorkerLoop } from "./worker/worker.js";

const config = loadConfig();
if (!config.OPENROUTER_API_KEY || !config.DIRECT_URL || !config.API_KEY) {
  throw new Error("OPENROUTER_API_KEY, DIRECT_URL and API_KEY are all required. See .env.example.");
}

const db = createPool(config.DIRECT_URL, config.DB_SCHEMA, config.WORKER_CONCURRENCY + 4);
await migrate(db, config.DB_SCHEMA);

const openRouter = new OpenRouterProvider(config.OPENROUTER_API_KEY);
const faults = config.ENABLE_FAULT_INJECTION ? new FaultInjectingProvider(openRouter) : undefined;
const router = new ModelRouter(faults ?? openRouter, {
  chains: DEFAULT_CHAINS,
  hosts: MODEL_HOSTS,
  onEvent: (event) => {
    recordEvent(db, { type: `router_${event.type}`, data: event }).catch((err) => app.log.error(err));
  },
});

let wakePoller = () => {};
const webhook = config.SENDCOMMS_WEBHOOK_SECRET ? { secret: config.SENDCOMMS_WEBHOOK_SECRET, onMail: () => wakePoller() } : undefined;
const voiceEnabled = Boolean(config.VAPI_PRIVATE_KEY && config.VAPI_PHONE_NUMBER_ID && config.PUBLIC_URL);
const voice = voiceEnabled
  ? { db, router, stream: openRouterStream(config.OPENROUTER_API_KEY), candidates: VOICE_CANDIDATES, hedgeMs: config.VOICE_HEDGE_MS, secret: config.API_KEY }
  : undefined;
const allowedRecipients = config.MAIL_ALLOWED_RECIPIENTS?.split(",").filter((entry) => entry.trim()) ?? [];
const demo = config.DEMO_ENABLED
  ? {
      db,
      router,
      allowedRecipients,
      allowedPrefixes: config.VOICE_ALLOWED_PREFIXES.split(",").map((prefix) => prefix.trim()).filter(Boolean),
      dailyBudgetUsd: config.DEMO_DAILY_BUDGET_USD,
      maxCallsPerDay: config.DEMO_MAX_CALLS_PER_DAY,
    }
  : undefined;
const app = buildApp(config, { db, router, apiKey: config.API_KEY, ...(faults ? { faults } : {}) }, webhook, voice, demo);

let mail: MailTransport = new SimulatedMailTransport(db);
let stopPoller = async () => {};
let stopConnecting = async () => {};
if (config.MAIL_TRANSPORT === "sendcomms") {
  const allowed = config.MAIL_ALLOWED_RECIPIENTS?.split(",").filter((entry) => entry.trim());
  if (!config.SENDCOMMS_AGENT_TOKEN || !allowed?.length) {
    throw new Error("MAIL_TRANSPORT=sendcomms needs SENDCOMMS_AGENT_TOKEN and MAIL_ALLOWED_RECIPIENTS. See .env.example.");
  }
  const client = new SendCommsClient(config.SENDCOMMS_AGENT_TOKEN);
  const deferred = new DeferredMailTransport();
  mail = deferred;
  // A mailbox outage must not stop the server starting, or it takes the API and phone calls down too.
  let connecting = true;
  const connected = (async () => {
    while (connecting) {
      try {
        const address = await client.me();
        deferred.connect(new SendCommsMailTransport(client, address, allowed));
        const poller = runMailPoller(new MailPoller(db, client, address), { intervalMs: config.MAIL_POLL_MS, onError: (err) => app.log.error(err) });
        stopPoller = poller.stop;
        wakePoller = poller.wake;
        app.log.info({ address }, "Sending and receiving real email");
        return;
      } catch (err) {
        app.log.error(err, "Could not reach the mailbox. Retrying in 30 seconds");
        await new Promise((resolve) => setTimeout(resolve, 30_000));
      }
    }
  })();
  stopConnecting = async () => {
    connecting = false;
    await Promise.race([connected, new Promise((resolve) => setTimeout(resolve, 1000))]);
  };
}

const worker = new ConversationWorker(db, router, mail);
const stopWorker = runWorkerLoop(worker, {
  inboundConcurrency: config.WORKER_CONCURRENCY,
  sendConcurrency: 2,
  idleMs: 500,
  onError: (err) => app.log.error(err),
});

const stopCaller = voiceEnabled
  ? runVoiceCaller(
      new VoiceCaller(db, {
        client: vapiClient(config.VAPI_PRIVATE_KEY as string),
        phoneNumberId: config.VAPI_PHONE_NUMBER_ID as string,
        baseUrl: config.PUBLIC_URL as string,
        secret: config.API_KEY,
        allowedPrefixes: config.VOICE_ALLOWED_PREFIXES.split(",").map((prefix) => prefix.trim()).filter(Boolean),
        allowedRecipients,
        maxDemoCallsPerDay: config.DEMO_MAX_CALLS_PER_DAY,
      }),
      { idleMs: 1000, onError: (err) => app.log.error(err) },
    )
  : async () => {};

const stopSummaries = runSummaries(db, router, { intervalMs: 60_000, onError: (err) => app.log.error(err) });
const stopLifecycle = runLifecycle(db, router, { planEveryMs: 60_000, idleMs: 2000, onError: (err) => app.log.error(err) });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stopConnecting()
      .then(() => Promise.all([stopWorker(), stopPoller(), stopCaller(), stopSummaries(), stopLifecycle(), app.close()]))
      .then(() => db.end())
      .then(
        () => process.exit(0),
        (err) => {
          app.log.error(err);
          process.exit(1);
        },
      );
  });
}

try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
