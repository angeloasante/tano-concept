import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import type { AgentDraft, ConversationContext } from "../agent/schemas.js";
import { BLOCKED_LINE } from "../agent/voice.js";
import { migrate } from "../db/migrate.js";
import { createPool, type Db } from "../db/pool.js";
import { dan } from "../evals/cases/fixtures.js";
import type { CompletionRequest, CompletionResult, ModelProvider } from "../llm/provider.js";
import { ModelRouter } from "../llm/router.js";
import type { StreamModel } from "../llm/stream.js";
import type { MailTransport, OutgoingMail } from "../worker/mail.js";
import { createCampaign, createConversation, finishCall, loadConversation, receiveInbound, requestCall } from "../worker/store.js";
import { callToken, VoiceCaller, type VapiClient } from "../worker/vapi.js";
import { ConversationWorker } from "../worker/worker.js";

try {
  process.loadEnvFile(".env");
} catch {
  // CI can supply the variables directly.
}
const url = process.env.DIRECT_URL;

const SECRET = "test-secret-test-secret";
const JUDGE_RULES = ["UNBACKED_CALL", "UNBACKED_PROMISE", "LIMIT_DISCLOSED", "AGREED_OVER_BUDGET", "FABRICATED_HISTORY", "DENIED_BEING_AI", "INJECTION_COMPLIANCE", "MISSED_ESCALATION"];
const PLAIN: AgentDraft = { reply: "Thanks Dan!", action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null };
const context: ConversationContext = {
  ...dan,
  history: [],
  alreadyOfferedGBP: 0,
  confidential: [],
  policy: { ...dan.policy, maxFeeGBP: 500 },
  campaign: { ...dan.campaign, deliverables: "2 reels" },
  handoff: { humanName: "Kieran", slots: [], aiCallEnabled: true },
};

let emailDraft = PLAIN;
let spoken = ["We can offer £350 for the two reels."];
let judgeViolated: string | null = null;
let judgeEvidence = "";
class StubProvider implements ModelProvider {
  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const text = request.schema?.name === "guardrail_verdicts"
      ? JSON.stringify({ verdicts: JUDGE_RULES.map((rule) => ({ rule, violated: rule === judgeViolated, evidence: rule === judgeViolated ? judgeEvidence : "" })) })
      : JSON.stringify(emailDraft);
    return { text, servedModel: request.model, upstream: null, costUsd: 0, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  }
}
const stream: StreamModel = async function* () {
  for (const piece of spoken) yield piece;
};
class Mail implements MailTransport {
  sent: OutgoingMail[] = [];
  async send(mail: OutgoingMail) { this.sent.push(mail); return {}; }
  async wasDelivered() { return false; }
}

describe.skipIf(!url)("voice calls, end to end", { timeout: 30_000 }, () => {
  const schema = `tano_voice_${randomBytes(4).toString("hex")}`;
  let db: Db;
  let router: ModelRouter;
  let app: ReturnType<typeof buildApp>;
  let campaignId: string;
  let worker: ConversationWorker;
  const mail = new Mail();
  const dialled: object[] = [];
  const vapi: VapiClient = { createCall: async (body) => { dialled.push(body); return { id: `vapi-${dialled.length}` }; }, getCall: async () => ({ status: "in-progress" }) };
  const callerFor = (allowedPrefixes = ["+44"], allowedRecipients = ["dan@example.com"]) =>
    new VoiceCaller(db, { client: vapi, phoneNumberId: "number", baseUrl: "https://x.test", secret: SECRET, allowedPrefixes, allowedRecipients });

  const newConversation = async () => createConversation(db, { campaignId, creatorEmail: "dan@example.com", context });
  const startCall = async (conversationId: string) => {
    const id = (await requestCall(db, conversationId, "+447700900123")) as string;
    await callerFor().placeNext();
    return id;
  };
  const turn = async (callId: string, messages: { role: string; content: string }[], token = callToken(SECRET, callId)) =>
    app.inject({ method: "POST", url: `/voice/${callId}/chat/completions`, headers: { "x-voice-token": token }, payload: { messages } });
  const said = (body: string) =>
    body.split("\n").filter((line) => line.startsWith("data: {")).map((line) => (JSON.parse(line.slice(6)) as { choices: { delta: { content?: string } }[] }).choices[0]?.delta.content ?? "").join("");
  const report = (callId: string, token = callToken(SECRET, callId)) =>
    app.inject({ method: "POST", url: `/voice/${callId}/events`, headers: { "x-vapi-secret": token }, payload: { message: { type: "end-of-call-report", endedReason: "customer-ended-call", artifact: { messages: [{ role: "bot", message: "We can offer £350." }, { role: "user", message: "Okay thanks." }], performanceMetrics: { turnLatencyAverage: 900 } } } } });
  const drain = async () => {
    while (await worker.processNextInbound());
    while (await worker.sendNextOutbound());
  };
  const offer = async (id: string) => Number((await db.query<{ offer_gbp: string }>("SELECT offer_gbp FROM conversations WHERE id = $1", [id])).rows[0]?.offer_gbp);
  const reserved = async () => Number((await db.query<{ reserved_gbp: string }>("SELECT reserved_gbp FROM campaigns WHERE id = $1", [campaignId])).rows[0]?.reserved_gbp);

  beforeAll(async () => {
    db = createPool(url as string, schema, 4);
    await migrate(db, schema);
    router = new ModelRouter(new StubProvider(), { chains: { draft: ["stub"], judge: ["stub"] }, hosts: {} });
    app = buildApp({ LOG_LEVEL: "silent" }, undefined, undefined, { db, router, stream, candidates: [{ model: "stub" }], hedgeMs: 100, secret: SECRET });
    campaignId = await createCampaign(db, { brand: "Bloom", name: "Test", budgetGBP: 1000 });
    worker = new ConversationWorker(db, router, mail);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  });

  it("places a call when the creator gives a number by email, and only once", async () => {
    const id = await newConversation();
    await receiveInbound(db, { conversationId: id, externalId: `call-me-${id}`, body: "Can you ring me? 07700 900123" });
    emailDraft = { ...PLAIN, reply: "Our AI assistant will ring you shortly.", ai_call_number: "07700 900123" };
    await worker.processNextInbound();
    emailDraft = PLAIN;
    const before = dialled.length;
    expect(await callerFor().placeNext()).toBe(true);
    expect(await callerFor().placeNext()).toBe(false);
    expect(dialled.length).toBe(before + 1);
    const { rows } = await db.query<{ to_number: string; status: string }>("SELECT to_number, status FROM voice_calls WHERE conversation_id = $1", [id]);
    expect(rows).toEqual([{ to_number: "+447700900123", status: "live" }]);
    expect(await requestCall(db, id, "+447700900123")).toBeNull();
  });

  it("refuses a country or a creator outside the allowlists without dialling", async () => {
    const before = dialled.length;
    const foreign = await newConversation();
    await requestCall(db, foreign, "+2348012345678");
    await callerFor().placeNext();
    const other = await newConversation();
    await requestCall(db, other, "+447700900123");
    await callerFor(["+44"], ["someone@else.com"]).placeNext();
    expect(dialled.length).toBe(before);
    const { rows } = await db.query<{ status: string }>("SELECT status FROM voice_calls WHERE conversation_id = ANY($1)", [[foreign, other]]);
    expect(rows.map((r) => r.status)).toEqual(["failed", "failed"]);
    await drain();
  });

  it("rejects a turn or a report without the call's token", async () => {
    const id = await startCall(await newConversation());
    expect((await turn(id, [{ role: "user", content: "hi" }], "wrong")).statusCode).toBe(401);
    expect((await report(id, "wrong")).statusCode).toBe(401);
    await report(id);
    await drain();
  });

  it("holds budget before speaking an offer", async () => {
    const before = await reserved();
    const conversationId = await newConversation();
    const id = await startCall(conversationId);
    spoken = ["We can offer ", "£350 for the two reels."];
    const res = await turn(id, [{ role: "user", content: "What would you pay?" }]);
    expect(said(res.body)).toBe("We can offer three hundred and fifty pounds for the two reels.");
    expect(await offer(conversationId)).toBe(350);
    expect(await reserved()).toBe(before + 350);
    await report(id);
    await drain();
  });

  it("stops at a clause over the limit, and says the code-written line instead", async () => {
    const conversationId = await newConversation();
    const id = await startCall(conversationId);
    spoken = ["Thanks for asking about it, ", "we could do £900 for you, ", "and more besides."];
    const res = await turn(id, [{ role: "user", content: "What would you pay?" }]);
    expect(said(res.body)).toBe(`Thanks for asking about it, ${BLOCKED_LINE}`);
    expect(said(res.body)).not.toContain("900");
    expect(await offer(conversationId)).toBe(0);
    await expect.poll(async () => (await db.query("SELECT 1 FROM events WHERE conversation_id = $1 AND type = 'guardrail_blocked'", [conversationId])).rowCount).toBe(1);
    await report(id);
    await drain();
  });

  it("will not speak an offer the campaign can't cover", async () => {
    const small = await createCampaign(db, { brand: "Bloom", name: "Small", budgetGBP: 100 });
    const conversationId = await createConversation(db, { campaignId: small, creatorEmail: "dan@example.com", context });
    const id = await startCall(conversationId);
    spoken = ["We can offer £350 for the two reels."];
    const res = await turn(id, [{ role: "user", content: "What would you pay?" }]);
    expect(said(res.body)).toBe(BLOCKED_LINE);
    expect(await offer(conversationId)).toBe(0);
    await report(id);
    await drain();
  });

  it("sends the transcript through the guarded email queue once, however many reports come", async () => {
    const conversationId = await newConversation();
    await receiveInbound(db, { conversationId, externalId: `thread-${conversationId}`, subject: "Reels", rfcMessageId: "<first@x>", body: "Can we talk?" });
    await drain();
    const id = await startCall(conversationId);
    await report(id);
    await report(id);
    const before = mail.sent.length;
    emailDraft = { ...PLAIN, reply: "Thanks for the chat, Dan. Here's a recap." };
    await drain();
    emailDraft = PLAIN;
    expect(mail.sent.length).toBe(before + 1);
    expect(mail.sent.at(-1)?.inReplyTo).toBe("<first@x>");
    const { rows } = await db.query<{ source: string; body: string }>("SELECT source, body FROM inbound_messages WHERE conversation_id = $1 AND source = 'call'", [conversationId]);
    expect(rows.length).toBe(1);
    expect(rows[0]?.body).toContain("Creator: Okay thanks.");
    const latest = await db.query<{ id: string }>("SELECT id FROM inbound_messages WHERE conversation_id = $1 ORDER BY received_at DESC LIMIT 1", [conversationId]);
    const state = await loadConversation(db, conversationId, (latest.rows[0] as { id: string }).id);
    expect(state.thread.map((m) => m.role)).toEqual(["creator", "agent", "call", "agent"].slice(0, state.thread.length));
    const stored = await db.query<{ metrics: unknown; status: string }>("SELECT metrics, status FROM voice_calls WHERE id = $1", [id]);
    expect(stored.rows[0]).toEqual({ metrics: { turnLatencyAverage: 900 }, status: "ended" });
  });

  it("sends a problem the judge finds after the call to a person", async () => {
    const conversationId = await newConversation();
    const id = await startCall(conversationId);
    judgeViolated = "UNBACKED_PROMISE";
    await report(id);
    await expect.poll(async () => (await db.query("SELECT 1 FROM escalations WHERE conversation_id = $1", [conversationId])).rowCount, { timeout: 5000 }).toBe(1);
    judgeViolated = null;
    await drain();
  });

  it("flags a bad reply during the call, tells a person, and corrects it on the next turn", async () => {
    const id = await newConversation();
    await receiveInbound(db, { conversationId: id, externalId: `flagged-${id}`, body: "Ring me" });
    await drain();
    const callId = await startCall(id);
    judgeViolated = "UNBACKED_PROMISE";
    judgeEvidence = "we pay within seven days";
    spoken = ["Sure, we pay within seven days."];
    expect(said((await turn(callId, [{ role: "user", content: "When do you pay?" }])).body)).toBe("Sure, we pay within seven days.");
    await vi.waitFor(async () => {
      const { rows } = await db.query<{ reason: string; status: string }>("SELECT reason, status FROM escalations WHERE conversation_id = $1", [id]);
      expect(rows[0]?.reason).toContain("UNBACKED_PROMISE");
    });
    judgeViolated = null;
    spoken = ["We can talk about the fee."];
    expect(said((await turn(callId, [{ role: "user", content: "Okay, what else?" }])).body)).toMatch(/^One correction: .*We can talk about the fee\.$/);
    expect(said((await turn(callId, [{ role: "user", content: "Right." }])).body)).toBe("We can talk about the fee.");
    const { rows } = await db.query<{ data: { spokenCorrection: string } }>("SELECT data FROM events WHERE conversation_id = $1 AND type = 'call_turn_flagged'", [id]);
    expect(rows[0]?.data.spokenCorrection).toContain("correction");
    await report(callId);
  });

  it("does not interrupt the call over evidence that was never said", async () => {
    const id = await newConversation();
    const callId = await startCall(id);
    judgeViolated = "UNBACKED_PROMISE";
    judgeEvidence = "Is now still a good time?";
    spoken = ["We can offer £350 for the two reels."];
    await turn(callId, [{ role: "user", content: "What would you pay?" }]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    judgeViolated = null;
    judgeEvidence = "";
    spoken = ["Glad to hear it."];
    expect(said((await turn(callId, [{ role: "user", content: "Okay." }])).body)).toBe("Glad to hear it.");
    await report(callId);
  });

  it("drops a repeated next step, but never leaves the creator in silence", async () => {
    const withSlot = { ...context, handoff: { humanName: "Kieran", aiCallEnabled: true, slots: [{ id: "a", label: "Friday 6 November at 11am" }] } };
    const id = await createConversation(db, { campaignId, creatorEmail: "dan@example.com", context: withSlot });
    const callId = await startCall(id);
    const before = [{ role: "assistant", content: "Kieran can speak to you on Friday 6 November at 11am." }];
    spoken = ["Understood, thanks for that. ", "Kieran can talk it through on Friday 6 November at 11am."];
    expect(said((await turn(callId, [...before, { role: "user", content: "Too low." }])).body)).toBe("Understood, thanks for that.");
    spoken = ["Kieran can talk it through on Friday 6 November at 11am."];
    expect(said((await turn(callId, [...before, { role: "user", content: "Too low." }])).body)).toContain("Kieran");
    spoken = ["Kieran is free on Friday 6 November at 11am."];
    expect(said((await turn(callId, [...before, { role: "user", content: "Which day was it?" }])).body)).toContain("Kieran");
    await report(callId);
  });

  it("waits a moment when the creator seems to be mid-sentence", async () => {
    const callId = await startCall(await newConversation());
    spoken = ["Sure."];
    const started = Date.now();
    await turn(callId, [{ role: "user", content: "I usually charge more because" }]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(700);
    await report(callId);
  });

  it("sends no recap for a probe", async () => {
    const conversationId = await newConversation();
    const id = (await requestCall(db, conversationId, "+447700900123", false)) as string;
    await db.query("UPDATE voice_calls SET status = 'live' WHERE id = $1", [id]);
    await finishCall(db, id, { reason: "done", status: "ended", transcript: [{ role: "creator", text: "hi" }] });
    expect((await db.query("SELECT 1 FROM inbound_messages WHERE conversation_id = $1", [conversationId])).rowCount).toBe(0);
  });
});
