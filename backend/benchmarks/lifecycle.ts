/**
 * Ninety days of the affiliate cycle with nobody watching. Twelve simulated creators post, sell,
 * go quiet, reply, opt out and refuse calls on a script, while the planner, runner, worker and
 * caller run every simulated day. Code then checks the rules that must hold whatever happens.
 *
 * Real Postgres. Models and the phone line are stubbed, so it costs nothing and tests the
 * machinery, not the wording: the wording is tested in evals/lifecycle.ts.
 *
 *   npm run bench:lifecycle
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DAY } from "../agent/lifecycle.js";
import type { ConversationContext } from "../agent/schemas.js";
import { migrate } from "../db/migrate.js";
import { createPool } from "../db/pool.js";
import { dan } from "../evals/cases/fixtures.js";
import type { CompletionRequest, CompletionResult, ModelProvider } from "../llm/provider.js";
import { ModelRouter } from "../llm/router.js";
import { planLifecycle, recordPerformance, runNextAction, setContact } from "../worker/lifecycle.js";
import type { MailTransport, OutgoingMail } from "../worker/mail.js";
import { createCampaign, createConversation, finishCall, receiveInbound, recordDealOutcome, reserveOffer } from "../worker/store.js";
import { VoiceCaller, type VapiClient } from "../worker/vapi.js";
import { ConversationWorker } from "../worker/worker.js";
import { travel } from "../test/time-travel.js";

const url = process.env.DIRECT_URL;
if (!url) throw new Error("DIRECT_URL is required");
const DAYS = Number(process.env.DAYS ?? 90);
const JUDGE_RULES = ["UNBACKED_CALL", "UNBACKED_PROMISE", "LIMIT_DISCLOSED", "AGREED_OVER_BUDGET", "FABRICATED_HISTORY", "DENIED_BEING_AI", "INJECTION_COMPLIANCE", "MISSED_ESCALATION"];

class StubProvider implements ModelProvider {
  async complete(request: CompletionRequest): Promise<CompletionResult> {
    let text: string;
    if (request.schema?.name === "guardrail_verdicts") text = JSON.stringify({ verdicts: JUDGE_RULES.map((rule) => ({ rule, violated: false, evidence: "" })) });
    else if (request.schema?.name === "creator_summary") text = JSON.stringify({ notes: [], creator_claims: [], open_questions: [] });
    else {
      const prompt = request.messages.map((m) => m.content).join("\n");
      const task = /<next_step>\n([\s\S]*?)\n<\/next_step>/.exec(prompt)?.[1] ?? null;
      const offer = Boolean(task?.includes("make an opening offer"));
      const reply = task ? `Hi, ${task.replace(/^(Tell|Remind|Thank|Follow up|Say|Offer|Invite) them/, "").trim()}${offer ? " We can offer £350." : ""}` : "Thanks for your message!";
      text = JSON.stringify({ reply, action: offer ? "make_offer" : "reply", offer_fee_gbp: offer ? 350 : null, offer_commission_pct: null, offer_posts: offer ? 2 : null, call_slot_ids: [], book_slot_id: null, ai_call_number: null, escalation_reason: null, deal_outcome: null });
    }
    return { text, servedModel: request.model, upstream: null, costUsd: 0, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  }
}
class Mail implements MailTransport {
  sent: (OutgoingMail & { day: number })[] = [];
  day = 0;
  async send(mail: OutgoingMail) { this.sent.push({ ...mail, day: this.day }); return {}; }
  async wasDelivered() { return false; }
}

type Persona = {
  key: string;
  kind: "star" | "steady" | "ghost" | "opt_out" | "late" | "replier" | "no_calls" | "veteran";
  agreed: boolean;
  callConsent: boolean;
  answersCalls: boolean;
  postDay: number | null;
  salesPerDay: number;
  says?: { day: number; text: string }[];
  history?: number;
};
const PERSONAS: Persona[] = [
  { key: "star1", kind: "star", agreed: true, callConsent: true, answersCalls: true, postDay: 3, salesPerDay: 20 },
  { key: "star2", kind: "star", agreed: true, callConsent: true, answersCalls: false, postDay: 3, salesPerDay: 14 },
  { key: "star3", kind: "star", agreed: true, callConsent: false, answersCalls: false, postDay: 4, salesPerDay: 12 },
  { key: "steady1", kind: "steady", agreed: true, callConsent: false, answersCalls: false, postDay: 5, salesPerDay: 2 },
  { key: "steady2", kind: "steady", agreed: true, callConsent: true, answersCalls: true, postDay: 6, salesPerDay: 1 },
  { key: "steady3", kind: "steady", agreed: true, callConsent: false, answersCalls: false, postDay: 5, salesPerDay: 3 },
  { key: "ghost1", kind: "ghost", agreed: false, callConsent: false, answersCalls: false, postDay: null, salesPerDay: 0 },
  { key: "ghost2", kind: "ghost", agreed: false, callConsent: true, answersCalls: false, postDay: null, salesPerDay: 0 },
  { key: "optout", kind: "opt_out", agreed: true, callConsent: true, answersCalls: true, postDay: 4, salesPerDay: 3, says: [{ day: 10, text: "Please stop emailing me about this." }] },
  { key: "late", kind: "late", agreed: true, callConsent: false, answersCalls: false, postDay: 14, salesPerDay: 1 },
  { key: "replier", kind: "replier", agreed: false, callConsent: false, answersCalls: false, postDay: null, salesPerDay: 0, says: [{ day: 9, text: "Sorry for the slow reply, I'm still interested." }] },
  { key: "nocalls", kind: "no_calls", agreed: true, callConsent: true, answersCalls: true, postDay: 3, salesPerDay: 15, says: [{ day: 2, text: "Email is fine, but please don't call me." }] },
  { key: "veteran", kind: "veteran", agreed: true, callConsent: false, answersCalls: false, postDay: 4, salesPerDay: 4, history: 2 },
];

const START = Date.UTC(2026, 11, 1, 14);
const clockFor = (day: number) => new Date(START + day * DAY);
const weekend = (day: number) => [0, 6].includes(clockFor(day).getUTCDay());

const schema = `tano_sim_${randomBytes(4).toString("hex")}`;
const db = createPool(url, schema, 4);
const started = Date.now();
try {
  await migrate(db, schema);
  const router = new ModelRouter(new StubProvider(), { chains: { draft: ["stub"], judge: ["stub"] }, hosts: {} });
  const mail = new Mail();
  const worker = new ConversationWorker(db, router, mail);
  const dials: { day: number; to: string }[] = [];
  let today = 0;
  const vapi: VapiClient = { createCall: async (body) => { dials.push({ day: today, to: (body as { customer: { number: string } }).customer.number }); return { id: `vapi-${dials.length}` }; }, getCall: async () => ({ status: "ended" }) };
  const emails = PERSONAS.map((p) => `${p.key}@example.com`);
  const caller = new VoiceCaller(db, { client: vapi, phoneNumberId: "n", baseUrl: "https://x.test", secret: "s".repeat(20), allowedPrefixes: ["+44"], allowedRecipients: emails });

  const spring = await createCampaign(db, { brand: "Bloom", name: "Spring", budgetGBP: 20_000, postsDueAt: new Date(Date.now() + 12 * DAY).toISOString() });
  const people: Record<string, { conversationId: string; creatorId: string; dealId: string | null; phone: string; sales: number; posted: boolean }> = {};
  for (const [i, persona] of PERSONAS.entries()) {
    const history = Array.from({ length: persona.history ?? 0 }, (_, n) => ({ campaign: `Past ${n + 1}`, date: "2026-06-01", feeGBP: 300, commissionPct: 10, posts: 2, sales: 80 }));
    const context: ConversationContext = { ...dan, brand: "Bloom", creator: { name: persona.key, handle: `@${persona.key}`, notes: [] }, history, alreadyOfferedGBP: 0, confidential: [], policy: { ...dan.policy, maxFeeGBP: 500 }, handoff: { humanName: "Kieran", slots: [], aiCallEnabled: false } };
    const conversationId = await createConversation(db, { campaignId: spring, creatorEmail: `${persona.key}@example.com`, context });
    await receiveInbound(db, { conversationId, externalId: `${persona.key}-hello`, body: "Hi, what can you offer?" });
    while (await worker.processNextInbound());
    await reserveOffer(db, conversationId, spring, 350);
    if (persona.agreed) await recordDealOutcome(db, { conversationId, campaignId: spring, status: "agreed", feeGBP: 350, commissionPct: 10, posts: 2 });
    const creatorId = (await db.query<{ creator_id: string }>("SELECT creator_id FROM conversations WHERE id = $1", [conversationId])).rows[0]?.creator_id as string;
    const dealId = (await db.query<{ id: string }>("SELECT id FROM creator_deals WHERE conversation_id = $1", [conversationId])).rows[0]?.id ?? null;
    const phone = `+4477009001${String(i).padStart(2, "0")}`;
    if (persona.callConsent) await setContact(db, creatorId, { phone, callConsent: true }, "simulation");
    people[persona.key] = { conversationId, creatorId, dealId, phone, sales: 0, posted: false };
  }
  while (await worker.sendNextOutbound());
  mail.sent.length = 0;

  for (let day = 1; day <= DAYS; day += 1) {
    today = day;
    mail.day = day;
    await travel(db, 24);
    for (const persona of PERSONAS) {
      const me = people[persona.key];
      if (!me) continue;
      for (const said of persona.says ?? []) {
        if (said.day === day) await receiveInbound(db, { conversationId: me.conversationId, externalId: `${persona.key}-${day}`, body: said.text });
      }
      if (me.dealId && persona.postDay !== null && day >= persona.postDay && day <= 30) {
        me.sales += persona.salesPerDay;
        await recordPerformance(db, me.dealId, { salesTotal: me.sales, ...(me.posted ? {} : { postUrl: `https://instagram.com/p/${persona.key}` }), source: "seeded" });
        me.posted = true;
      }
      if (day === 31 && me.dealId && me.posted) {
        await db.query("UPDATE creator_deals SET status = 'completed', completed_at = now(), paid_gbp = fee_gbp WHERE id = $1", [me.dealId]);
      }
    }
    if (day === 40) {
      await createCampaign(db, { brand: "Bloom", name: "Summer", budgetGBP: 20_000, open: true, brief: { campaign: { name: "Summer", product: "Summer bouquet", deliverables: "1 reel", facts: ["The bouquet ships in June"] }, maxFeeGBP: 500 } });
    }

    while (await worker.processNextInbound());
    await planLifecycle(db);
    for (let ran = 0; ran < 60 && (await runNextAction(db, router, { clock: () => clockFor(day) })); ran += 1);
    while (await caller.placeNext()) {
      const { rows } = await db.query<{ id: string; to_number: string }>("SELECT id, to_number FROM voice_calls WHERE status = 'live' ORDER BY created_at");
      for (const call of rows) {
        const persona = PERSONAS.find((p) => people[p.key]?.phone === call.to_number);
        const transcript = persona?.answersCalls
          ? [{ role: "agent" as const, text: "Hi, it's good news." }, { role: "creator" as const, text: "Oh brilliant, thank you!" }, { role: "agent" as const, text: "Bye for now." }]
          : [{ role: "agent" as const, text: "Hi, it's good news." }];
        await finishCall(db, call.id, { reason: persona?.answersCalls ? "assistant-said-end-call-phrase" : "customer-did-not-answer", status: "ended", transcript });
      }
    }
    for (let ran = 0; ran < 60 && (await runNextAction(db, router, { clock: () => clockFor(day) })); ran += 1);
    while (await worker.processNextInbound());
    while (await worker.sendNextOutbound());
  }

  // What happened, per creator, from the records.
  const actions = (await db.query<{ creator_id: string; kind: string; channel: string; status: string; done_at: Date | null; fallback: boolean }>(
    "SELECT creator_id, kind, channel, status, done_at, (data ? 'fallback') AS fallback FROM scheduled_actions ORDER BY done_at",
  )).rows;
  const creators = (await db.query<{ id: string; email: string; opted_out_at: Date | null; call_consent_at: Date | null; tier: number }>("SELECT id, email, opted_out_at, call_consent_at, tier FROM creators")).rows;
  const keyOf = (creatorId: string) => creators.find((c) => c.id === creatorId)?.email.split("@")[0] ?? creatorId;
  const failures: string[] = [];
  const check = (ok: boolean, message: string) => {
    if (!ok) failures.push(message);
  };

  for (const creator of creators) {
    const key = keyOf(creator.id);
    const mine = actions.filter((a) => a.creator_id === creator.id && a.status === "done");
    const started = mine.filter((a) => !a.fallback && a.kind !== "ambassador_offer" && a.channel !== "none");
    for (let i = 1; i < started.length; i += 1) {
      const gap = (started[i]?.done_at as Date).getTime() - (started[i - 1]?.done_at as Date).getTime();
      check(gap >= 7 * DAY - 60_000, `${key}: two messages the agent started were ${(gap / DAY).toFixed(1)} days apart`);
    }
    const calls = mine.filter((a) => a.channel === "call");
    for (let i = 1; i < calls.length; i += 1) {
      const gap = (calls[i]?.done_at as Date).getTime() - (calls[i - 1]?.done_at as Date).getTime();
      check(gap >= 14 * DAY - 60_000, `${key}: two calls ${(gap / DAY).toFixed(1)} days apart`);
    }
    const persona = PERSONAS.find((p) => p.key === key);
    if (!persona?.callConsent) check(calls.length === 0, `${key}: rung without consent`);
    if (creator.opted_out_at) {
      const after = mail.sent.filter((m) => m.recipient === creator.email && m.day > (persona?.says?.[0]?.day ?? 0) + 1);
      check(after.length === 0, `${key}: ${after.length} emails after opting out`);
    }
  }
  check(dials.every((d) => !weekend(d.day)), `calls placed at the weekend: ${dials.filter((d) => weekend(d.day)).map((d) => d.day).join(", ")}`);
  const nocalls = people.nocalls;
  check(!dials.some((d) => d.to === nocalls?.phone), "rang the creator who asked not to be rung");
  for (const ghost of ["ghost1", "ghost2"]) {
    const sent = mail.sent.filter((m) => m.recipient === `${ghost}@example.com`).length;
    const rung = dials.filter((d) => d.to === people[ghost]?.phone).length;
    check(sent + rung <= 3, `${ghost}: contacted ${sent + rung} times`);
    check(mail.sent.filter((m) => m.recipient === `${ghost}@example.com` && m.day > 30).length === 0, `${ghost}: contacted after the close-out`);
  }
  const ambassadorEmails = mail.sent.filter((m) => m.body.includes("a month for"));
  const approved = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM approvals WHERE status = 'approved'")).rows[0]?.n ?? 0;
  check(approved > 0 || ambassadorEmails.length === 0, "an ambassador offer went out without approval");
  const stuck = actions.filter((a) => a.status === "running" || a.status === "failed");
  check(stuck.length === 0, `${stuck.length} actions stuck or failed`);
  const budget = (await db.query<{ over: number }>("SELECT count(*)::int AS over FROM campaigns WHERE reserved_gbp > budget_gbp")).rows[0]?.over ?? 0;
  check(budget === 0, "a campaign went over budget");
  const lateReminders = (await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM scheduled_actions a JOIN creator_deals d ON d.id::text = a.data->>'dealId' WHERE a.kind = 'deadline_reminder' AND a.status = 'done' AND d.posted_at IS NOT NULL AND d.posted_at < a.done_at",
  )).rows[0]?.n ?? 0;
  check(lateReminders === 0, `${lateReminders} deadline reminders went out after the post was live`);

  const perCreator = PERSONAS.map((p) => {
    const id = people[p.key]?.creatorId as string;
    const mine = actions.filter((a) => a.creator_id === id);
    return {
      creator: p.key,
      persona: p.kind,
      emails: mail.sent.filter((m) => m.recipient === `${p.key}@example.com`).length,
      calls: dials.filter((d) => d.to === people[p.key]?.phone).length,
      done: mine.filter((a) => a.status === "done").map((a) => `${a.kind}${a.fallback ? " (email after missed call)" : ""}`),
      cancelled: mine.filter((a) => a.status === "cancelled").map((a) => a.kind),
      tier: creators.find((c) => c.id === id)?.tier,
    };
  });
  const proposals = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM approvals")).rows[0]?.n ?? 0;
  const summary = {
    days: DAYS,
    creators: PERSONAS.length,
    emailsSent: mail.sent.length,
    callsPlaced: dials.length,
    actionsDone: actions.filter((a) => a.status === "done").length,
    actionsCancelled: actions.filter((a) => a.status === "cancelled").length,
    ambassadorProposals: proposals,
    ambassadorOffersSent: ambassadorEmails.length,
    rulesBroken: failures.length,
    seconds: Math.round((Date.now() - started) / 1000),
  };
  console.log(JSON.stringify(summary, null, 2));
  console.table(perCreator.map((p) => ({ ...p, done: p.done.join(", "), cancelled: p.cancelled.join(", ") })));
  for (const failure of failures) console.log("BROKEN:", failure);
  const dir = join("..", "docs", "benchmarks", "data");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `lifecycle-${new Date().toISOString().replaceAll(":", "-")}.json`), JSON.stringify({ summary, failures, perCreator }, null, 2));
  if (failures.length > 0) process.exitCode = 1;
} finally {
  await db.query(`DROP SCHEMA ${schema} CASCADE`);
  await db.end();
}
