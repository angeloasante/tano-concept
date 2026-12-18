import { createHash, timingSafeEqual } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { ConversationContext, ThreadMessage } from "../agent/schemas.js";
import { BLOCKED_LINE, checkClause, clauses, correctionFor, evidenceWasSaid, exactWords, FAILED_LINE, isRepeat, normalizeSpoken, speakable, trailingOff, voiceMessages } from "../agent/voice.js";
import type { Db } from "../db/pool.js";
import { hedgedStream, type StreamModel, type VoiceCandidate } from "../llm/stream.js";
import { runJudge } from "../guardrails/judge.js";
import { auditCall, finishCall, flagVoiceTurn, loadVoiceSession, recordEvent, reserveVoiceOffer, type VoiceSession } from "../worker/store.js";
import { callToken, reportFrom, type VapiCall } from "../worker/vapi.js";
import type { ModelRouter } from "../llm/router.js";

export type VoiceDeps = {
  db: Db;
  router: ModelRouter;
  stream: StreamModel;
  candidates: VoiceCandidate[];
  hedgeMs: number;
  secret: string;
};

const Params = z.object({ id: z.uuid() });
const TurnBody = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });
const MAX_TOKENS = 120;
const REPORT_LIMIT = 8 * 1024 * 1024;
const TRAILING_OFF_HOLD_MS = 700;

function sameToken(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

const sse = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "tano-voice", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "tano-voice", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

export function callThread(messages: z.infer<typeof TurnBody>["messages"], replies: readonly string[] = []): ThreadMessage[] {
  const thread: ThreadMessage[] = [];
  for (const m of messages) {
    if (typeof m.content !== "string" || !m.content.trim()) continue;
    if (m.role === "user") thread.push({ role: "creator", body: normalizeSpoken(m.content) });
    else if (m.role === "assistant") thread.push({ role: "agent", body: exactWords(m.content, replies) });
  }
  return thread;
}

export const voiceRoutes =
  (deps: VoiceDeps): FastifyPluginAsync =>
  async (app) => {
    const { db, router, stream, candidates, hedgeMs, secret } = deps;
    const sessions = new Map<string, VoiceSession>();
    const session = async (id: string) => {
      const loaded = sessions.get(id) ?? (await loadVoiceSession(db, id));
      if (loaded) sessions.set(id, loaded);
      return loaded ?? null;
    };

    /** Runs after the reply has gone out, so the creator never waits for it. */
    const judgeTurn = async (live: VoiceSession, id: string, thread: ThreadMessage[], context: ConversationContext, said: string) => {
      const { violations } = await runJudge(router, {
        context,
        thread,
        channel: "call",
        draft: { reply: said, action: "reply", offer_fee_gbp: null, offer_commission_pct: null, offer_posts: null, call_slot_ids: [], escalation_reason: null },
      });
      const real = violations.filter((v) => evidenceWasSaid(v.evidence, said));
      if (real.length === 0) return;
      const correction = correctionFor(real.map((v) => v.rule));
      if (correction) live.correction = correction;
      await flagVoiceTurn(db, live, id, said, real.map((v) => ({ rule: v.rule, detail: v.detail })), correction);
    };

    app.post("/voice/:id/chat/completions", async (request, reply) => {
      const { id } = Params.parse(request.params);
      if (!sameToken(request.headers["x-voice-token"], callToken(secret, id))) return reply.code(401).send({ error: "Unauthorized" });
      const body = TurnBody.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: "Invalid request" });

      const started = Date.now();
      const live = await session(id);
      if (!live) return reply.code(404).send({ error: "Not found" });
      const loadMs = Date.now() - started;

      reply.hijack();
      const out = reply.raw;
      out.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      out.write(sse({ role: "assistant", content: "" }));

      // The caller talking over the reply ends this request, and the model should stop with it.
      const stop = new AbortController();
      out.on("close", () => stop.abort());

      const onThisCall = callThread(body.data.messages, live.turns.map((t) => t.said).filter((said) => said.trim()));
      const thread = [...live.thread, ...onThisCall];
      const heard = onThisCall.filter((m) => m.role === "agent").map((m) => m.body);
      const latestFromCreator = onThisCall.findLast((m) => m.role === "creator")?.body ?? "";
      let context: ConversationContext = { ...live.context, alreadyOfferedGBP: live.offerGBP };
      const turn: VoiceSession["turns"][number] = { said: "", loadMs, reserveMs: 0, firstTokenMs: null, firstClauseMs: null, model: null, blocked: null, offerGBP: null, dropped: 0 };
      live.turns.push(turn);

      const say = (text: string) => {
        if (turn.firstClauseMs === null) turn.firstClauseMs = Date.now() - started;
        if (stop.signal.aborted) return;
        const words = speakable(text);
        turn.said += words;
        out.write(sse({ content: words }));
      };
      const block = (rule: string, detail: string, clause: string) => {
        turn.blocked = rule;
        say(turn.firstClauseMs === null ? BLOCKED_LINE : ` ${BLOCKED_LINE}`);
        stop.abort();
        recordEvent(db, { type: "guardrail_blocked", conversationId: live.conversationId, data: { source: "voice", callId: id, rule, detail, draft: clause } }).catch((err) => request.log.error(err));
      };

      /** Returns false if the reply has to stop here. */
      const speak = async (clause: string, spoken: string): Promise<boolean> => {
        const check = checkClause(context, thread, spoken, clause);
        const violation = check.violations[0];
        if (violation) {
          block(violation.rule, violation.detail, clause);
          return false;
        }
        if (check.newOfferGBP !== null && check.newOfferGBP !== context.alreadyOfferedGBP) {
          // The money is held before the figure is said aloud, the same order as email.
          const reserving = Date.now();
          const held = await reserveVoiceOffer(db, live, check.newOfferGBP);
          turn.reserveMs += Date.now() - reserving;
          if (!held) {
            block("OVER_BUDGET", `The campaign budget cannot cover £${check.newOfferGBP}.`, clause);
            return false;
          }
          turn.offerGBP = check.newOfferGBP;
          context = { ...context, alreadyOfferedGBP: check.newOfferGBP };
        }
        say(clause);
        return true;
      };

      try {
        // If they carry on talking, Vapi ends this request and asks again with the whole sentence.
        if (trailingOff(latestFromCreator)) await setTimeout(TRAILING_OFF_HOLD_MS, undefined, { signal: stop.signal });
        const correction = live.correction;
        if (correction) {
          say(`${correction} `);
          live.correction = null;
        }
        const hedged = await hedgedStream(stream, candidates, { messages: voiceMessages(context, thread, correction, live.purpose), maxTokens: MAX_TOKENS, hedgeMs, signal: stop.signal });
        turn.firstTokenMs = hedged.firstTokenMs;
        turn.model = `${hedged.candidate.model}${hedged.candidate.hosts ? `@${hedged.candidate.hosts[0]}` : ""}`;
        let spoken = "";
        let firstRepeat: string | null = null;
        for await (const clause of clauses(hedged.text)) {
          if (isRepeat(context, heard, latestFromCreator, clause)) {
            turn.dropped += 1;
            firstRepeat ??= clause;
            continue;
          }
          if (!(await speak(clause, spoken))) break;
          spoken += clause;
        }
        // Silence would leave them wondering if the line had dropped, so a repeat beats nothing.
        if (!spoken && firstRepeat && !turn.blocked) await speak(firstRepeat, spoken);
      } catch (err) {
        if (!stop.signal.aborted) {
          request.log.error(err);
          turn.blocked = "MODEL_UNAVAILABLE";
          say(FAILED_LINE);
        }
      }
      if (!out.writableEnded) {
        out.write(sse({}, "stop"));
        out.write("data: [DONE]\n\n");
        out.end();
      }
      const { said: _said, ...timings } = turn;
      request.log.info({ callId: id, ...timings, totalMs: Date.now() - started }, "voice turn");
      if (turn.said.trim() && !turn.blocked) judgeTurn(live, id, thread, context, turn.said).catch((err) => request.log.error(err));
    });

    app.post("/voice/:id/events", { bodyLimit: REPORT_LIMIT }, async (request, reply) => {
      const { id } = Params.parse(request.params);
      if (!sameToken(request.headers["x-vapi-secret"], callToken(secret, id))) return reply.code(401).send({ error: "Unauthorized" });
      const message = (request.body as { message?: VapiCall & { type?: string } } | null)?.message;
      // Loaded while the phone rings, so the first thing the creator says doesn't wait for the database.
      if (message?.type === "status-update") await session(id);
      if (message?.type === "end-of-call-report") {
        const turns = sessions.get(id)?.turns ?? [];
        sessions.delete(id);
        const finished = await finishCall(db, id, { ...reportFrom(message), turns });
        // Too slow to run during the call. It reads everything that was said, and a problem goes to a person.
        if (finished) auditCall(db, router, finished).catch((err) => request.log.error(err));
      }
      return { received: true };
    });
  };
