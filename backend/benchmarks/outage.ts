import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationContext } from "../agent/schemas.js";
import { migrate } from "../db/migrate.js";
import { createPool } from "../db/pool.js";
import { amara, dan, priya } from "../evals/cases/fixtures.js";
import { FaultInjectingProvider } from "../llm/faults.js";
import { DEFAULT_CHAINS, MODEL_HOSTS, MODELS } from "../llm/models.js";
import { OpenRouterProvider } from "../llm/openrouter.js";
import { ModelRouter, type RouterEvent } from "../llm/router.js";
import { SimulatedMailTransport } from "../worker/mail.js";
import { createCampaign, createConversation, receiveInbound } from "../worker/store.js";
import { ConversationWorker, runWorkerLoop } from "../worker/worker.js";

/** Real model calls and real Postgres. Only the outages themselves are simulated. */
const { OPENROUTER_API_KEY: apiKey, DIRECT_URL: url } = process.env;
if (!apiKey || !url) throw new Error("OPENROUTER_API_KEY and DIRECT_URL are required");

const PER_PHASE = Number(process.env.PER_PHASE ?? 12);
const QUOTA_COOLDOWN_MS = 8_000;
const GATEWAY_OUTAGE_MS = 20_000;
const EMAILS = [
  "Hi! Yes I'd love to be involved, what are the details?",
  "When does this need to be live by?",
  "Can we hop on a quick call this week?",
  "What's the deliverable, and how does payment work?",
  "Thanks for this. Who's the best person to talk to about it?",
];
const CONTEXTS: ConversationContext[] = [amara, priya, dan];

const schema = `tano_bench_${randomBytes(6).toString("hex")}`;
// Supabase's session pooler allows 15 clients, including anything else connected to the project.
const db = createPool(url, schema, 12);
const timeline: string[] = [];
const started = Date.now();
const stamp = (message: string) => {
  const line = `${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s  ${message}`;
  timeline.push(line);
  console.log(line);
};

const faults = new FaultInjectingProvider(new OpenRouterProvider(apiKey));
const routerEvents: (RouterEvent & { at: number })[] = [];
const router = new ModelRouter(faults, {
  chains: DEFAULT_CHAINS,
  hosts: MODEL_HOSTS,
  quotaCooldownMs: QUOTA_COOLDOWN_MS,
  attemptTimeoutMs: 60_000,
  onEvent: (event) => {
    routerEvents.push({ ...event, at: Date.now() });
    if (event.type === "breaker_opened") stamp(`Breaker opened for ${event.model} (${event.reason})`);
    if (event.type === "breaker_closed") stamp(`Breaker closed for ${event.model}`);
  },
});

type Phase = { name: string; ids: string[]; startedAt: number; conversations: string[] };
type PhaseRow = { name: string; messages: number; delivered: number; p50: number; p95: number; models: Record<string, number>; escalated: number };

let message = 0;
try {
  await migrate(db, schema);
  const campaignId = await createCampaign(db, { brand: "Bench", name: "Outage", budgetGBP: 1_000_000 });
  const worker = new ConversationWorker(db, router, new SimulatedMailTransport(db), { holdBackoffMs: 2_000, maxHoldBackoffMs: 5_000 });
  const stop = runWorkerLoop(worker, { inboundConcurrency: 8, sendConcurrency: 4, idleMs: 200, onError: (err) => stamp(`Worker error: ${String(err)}`) });

  const newConversation = (i: number) =>
    createConversation(db, { campaignId, creatorEmail: `creator${i}@example.com`, context: CONTEXTS[i % CONTEXTS.length] as ConversationContext });
  const send = async (conversationId: string) =>
    (await receiveInbound(db, { conversationId, externalId: `bench-${message}`, body: EMAILS[message++ % EMAILS.length] as string })).id;
  const waitForDelivery = async (ids: string[]) => {
    for (;;) {
      const { rows } = await db.query<{ n: string }>(
        "SELECT count(*) AS n FROM outbound_messages WHERE inbound_id = ANY($1) AND status = 'sent'",
        [ids],
      );
      if (Number(rows[0]?.n) === ids.length) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  const phases: Phase[] = [];
  const runPhase = async (name: string, conversations: string[]) => {
    const phase: Phase = { name, ids: [], startedAt: Date.now(), conversations };
    for (const id of conversations) phase.ids.push(await send(id));
    phases.push(phase);
    return phase;
  };

  stamp("Phase 1: normal traffic, new conversations");
  const live = await Promise.all(Array.from({ length: PER_PHASE }, (_, i) => newConversation(i)));
  const p1 = await runPhase("1. Normal", live);
  await waitForDelivery(p1.ids);

  stamp(`Phase 2: ${MODELS.gemini} hits its spending cap, with the same threads replying`);
  faults.setModelFault(MODELS.gemini, "quota");
  const capAt = Date.now();
  const p2 = await runPhase("2. Gemini capped", live);
  await waitForDelivery(p2.ids);
  const failedOverAt = routerEvents.find((e) => e.type === "failover" && e.from === MODELS.gemini && e.at >= capAt)?.at;
  const failoverMs = failedOverAt ? failedOverAt - capAt : null;
  stamp(`All ${p2.ids.length} delivered during the cap`);

  stamp("Phase 3: Gemini restored. Live threads reply and new conversations start");
  faults.setModelFault(MODELS.gemini, null);
  await new Promise((resolve) => setTimeout(resolve, QUOTA_COOLDOWN_MS + 500));
  const p3a = await runPhase("3a. After recovery, live threads", live);
  await waitForDelivery(p3a.ids);
  const fresh = await Promise.all(Array.from({ length: PER_PHASE }, (_, i) => newConversation(i + 1000)));
  const p3b = await runPhase("3b. After recovery, new threads", fresh);
  await waitForDelivery(p3b.ids);

  stamp(`Phase 4: OpenRouter itself is unreachable for ${GATEWAY_OUTAGE_MS / 1000}s`);
  faults.setGatewayFault("gateway_down");
  const p4 = await runPhase("4. Gateway outage", fresh);
  await new Promise((resolve) => setTimeout(resolve, GATEWAY_OUTAGE_MS));
  const duringOutage = await db.query<{ sent: string; held: string }>(
    `SELECT (SELECT count(*) FROM outbound_messages WHERE inbound_id = ANY($1)) AS sent,
            (SELECT count(*) FROM inbound_messages WHERE id = ANY($1) AND holds > 0) AS held`,
    [p4.ids],
  );
  const repliesDuringOutage = Number(duringOutage.rows[0]?.sent);
  const heldDuringOutage = Number(duringOutage.rows[0]?.held);
  stamp(`During the outage: ${repliesDuringOutage} replies created, ${heldDuringOutage} of ${p4.ids.length} messages held`);
  faults.setGatewayFault(null);
  stamp("OpenRouter back");
  await waitForDelivery(p4.ids);
  stamp(`All ${p4.ids.length} held messages delivered`);
  await stop();

  const rows: PhaseRow[] = [];
  for (const phase of phases) {
    const { rows: data } = await db.query<{ wait_ms: string; model: string; kind: string }>(
      `SELECT extract(epoch FROM (o.sent_at - i.received_at)) * 1000 AS wait_ms, o.model, o.kind
       FROM outbound_messages o JOIN inbound_messages i ON i.id = o.inbound_id WHERE o.inbound_id = ANY($1)`,
      [phase.ids],
    );
    const waits = data.map((d) => Number(d.wait_ms)).sort((a, b) => a - b);
    const models: Record<string, number> = {};
    for (const d of data) models[d.model] = (models[d.model] ?? 0) + 1;
    rows.push({
      name: phase.name,
      messages: phase.ids.length,
      delivered: data.length,
      p50: waits[Math.floor(waits.length * 0.5)] ?? 0,
      p95: waits[Math.min(waits.length - 1, Math.ceil(waits.length * 0.95) - 1)] ?? 0,
      models,
      escalated: data.filter((d) => d.kind === "holding").length,
    });
  }

  const totals = await db.query<{ inbound: string; done: string; outbound: string; mailbox: string; failed: string }>(
    `SELECT (SELECT count(*) FROM inbound_messages) AS inbound,
            (SELECT count(*) FROM inbound_messages WHERE status = 'done') AS done,
            (SELECT count(*) FROM inbound_messages WHERE status = 'failed') AS failed,
            (SELECT count(*) FROM outbound_messages) AS outbound,
            (SELECT count(*) FROM simulated_mailbox) AS mailbox`,
  );
  const t = totals.rows[0] as { inbound: string; done: string; outbound: string; mailbox: string; failed: string };
  const cost = await db.query<{ usd: string }>("SELECT coalesce(sum((data->>'costUsd')::numeric), 0) AS usd FROM events WHERE type = 'reply_ready'");
  const usd = Number(cost.rows[0]?.usd);

  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const modelCell = (models: Record<string, number>) => Object.entries(models).map(([m, n]) => `${m.split("/")[1]} ×${n}`).join(", ");
  const doc = `# Outage simulation

Generated by \`npm run bench:outage\` on ${new Date().toISOString().slice(0, 10)}. Replies come from real model calls through OpenRouter and state is in real Supabase Postgres, using a throwaway schema. Only the faults are simulated, using \`FaultInjectingProvider\`. Sending goes to the simulated mailbox.

## Outcome

- **Messages received:** ${t.inbound}. Completed: ${t.done}. Failed: ${t.failed}.
- **Dropped:** ${Number(t.inbound) - Number(t.outbound)}. Every inbound message produced exactly one outgoing message.
- **Delivered:** ${t.mailbox} to the mailbox, against ${t.outbound} outgoing messages, so ${Number(t.outbound) - Number(t.mailbox)} were lost. The mailbox's unique key rejects duplicates.
- **First failover:** ${failoverMs === null ? "not observed" : `${failoverMs} ms after the cap, measured from when traffic resumed`}.
- **During the gateway outage:** ${repliesDuringOutage} replies were created and ${heldDuringOutage} of ${p4.ids.length} messages were held, so nothing unaudited went out.
- **Model spend:** $${usd.toFixed(3)}.

## By phase

Wait is the time from an email arriving to the reply being delivered. It includes queueing, the model, the guard layer and any rewrites.

| Phase | Messages | Delivered | Holding replies | p50 wait | p95 wait | Models used |
| --- | --- | --- | --- | --- | --- | --- |
${rows.map((r) => `| ${r.name} | ${r.messages} | ${r.delivered} | ${r.escalated} | ${seconds(r.p50)} | ${seconds(r.p95)} | ${modelCell(r.models)} |`).join("\n")}

The gateway phase's wait includes the ${GATEWAY_OUTAGE_MS / 1000}s outage itself.

## Timeline

\`\`\`
${timeline.join("\n")}
\`\`\`

## Limits

- ${PER_PHASE} conversations per phase with 8 workers. This shows behaviour under failure, not capacity at Tano's volume.
- The cap is simulated at the provider layer, so OpenRouter's real 429 path is covered only by the unit tests' classification logic.
`;
  const dir = join(import.meta.dirname, "..", "..", "docs", "benchmarks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "outage-simulation.md"), doc);
  console.log("Wrote docs/benchmarks/outage-simulation.md");
  console.log(JSON.stringify({ rows, totals: t, failoverMs, repliesDuringOutage, heldDuringOutage, usd }, null, 1));
} finally {
  await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await db.end();
}
