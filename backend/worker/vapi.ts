import { createHmac } from "node:crypto";
import { firstMessage, type CallPurpose } from "../agent/voice.js";
import type { ConversationContext } from "../agent/schemas.js";
import type { Db } from "../db/pool.js";
import { isDemoConversation } from "./demo.js";
import { isAllowedRecipient } from "./sendcomms.js";
import { finishCall, recordEvent } from "./store.js";

const API = "https://api.vapi.ai";
export const MAX_CALL_SECONDS = 300;

/** Needs no storage, and goes in a header so it stays out of URLs and logs. */
export function callToken(secret: string, callId: string): string {
  return createHmac("sha256", secret).update(`voice:${callId}`).digest("hex");
}

/**
 * Every setting here is about the gap between the caller stopping and the voice starting. Flux
 * decides the turn has ended in the transcriber, so nothing else adds its own wait. The model is
 * our own endpoint, because that is the only place a clause can be checked before it is spoken.
 */
export function assistantConfig(input: { baseUrl: string; callId: string; token: string; context: ConversationContext; purpose?: CallPurpose | null }) {
  const { baseUrl, callId, token, context, purpose = null } = input;
  return {
    name: `${context.agentName} (Tano concept)`,
    firstMessage: firstMessage(context, purpose),
    firstMessageMode: "assistant-speaks-first",
    transcriber: {
      provider: "deepgram",
      model: "flux-general-en",
      language: "en",
      // 0.6 split sentences in half and 0.7 was half a second slower. The server also waits on a turn that trails off.
      eotThreshold: 0.65,
      eotTimeoutMs: 2000,
      keyterm: [context.brand, context.creator.name.split(" ")[0], context.handoff.humanName, "last offer", "quid"].filter(Boolean),
    },
    model: {
      provider: "custom-llm",
      url: `${baseUrl}/voice/${callId}`,
      model: "tano-voice",
      headers: { "x-voice-token": token },
      temperature: 0.4,
      maxTokens: 120,
      timeoutSeconds: 8,
      messages: [{ role: "system", content: "The system prompt is built by the server on each turn." }],
    },
    voice: {
      provider: "deepgram",
      model: "flux",
      voiceId: "gemma",
      chunkPlan: { enabled: true, minCharacters: 10, punctuationBoundaries: [".", "!", "?", ",", ";", ":"] },
    },
    startSpeakingPlan: { waitSeconds: 0 },
    // One word was enough to stop her mid-sentence. Vapi still lets "stop" or "no" through at once.
    stopSpeakingPlan: { numWords: 2, voiceSeconds: 0.3, backoffSeconds: 0.5 },
    backgroundSound: "off",
    // Vapi matches these against its own transcript of her voice, which has heard "by for now".
    endCallPhrases: ["Bye for now", "By for now"],
    maxDurationSeconds: MAX_CALL_SECONDS,
    artifactPlan: { recordingEnabled: true },
    server: { url: `${baseUrl}/voice/${callId}/events`, secret: token },
    serverMessages: ["end-of-call-report", "status-update"],
    metadata: { tanoCallId: callId },
  };
}

export type VapiClient = {
  createCall(body: object): Promise<{ id: string; webSocketUrl?: string }>;
  getCall(id: string): Promise<VapiCall>;
};

export type VapiCall = {
  status?: string;
  endedReason?: string;
  artifact?: { messages?: VapiMessage[]; performanceMetrics?: unknown };
  messages?: VapiMessage[];
};
export type VapiMessage = { role?: string; message?: string; content?: string };

export function vapiClient(apiKey: string): VapiClient {
  const request = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${API}${path}`, { ...init, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Vapi ${path} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json() as Promise<Record<string, unknown>>;
  };
  return {
    async createCall(body) {
      const data = await request("/call", { method: "POST", body: JSON.stringify(body) });
      const transport = data.transport as { websocketCallUrl?: string } | undefined;
      return { id: data.id as string, ...(transport?.websocketCallUrl ? { webSocketUrl: transport.websocketCallUrl } : {}) };
    },
    getCall: (id) => request(`/call/${id}`) as Promise<VapiCall>,
  };
}

export type VoiceCallerOptions = {
  client: VapiClient;
  phoneNumberId: string;
  baseUrl: string;
  secret: string;
  allowedPrefixes: readonly string[];
  allowedRecipients: readonly string[];
  /** Demo creators have in-app addresses, so they're allowed calls by number instead, with a daily cap. */
  maxDemoCallsPerDay?: number;
};

type ReadyCall = { id: string; conversation_id: string; to_number: string; creator_email: string; context: ConversationContext; purpose: CallPurpose | null };

export class VoiceCaller {
  constructor(private readonly db: Db, private readonly options: VoiceCallerOptions) {}

  /** Dials at most one waiting call. Returns false if none was ready. */
  async placeNext(): Promise<boolean> {
    const { rows } = await this.db.query<ReadyCall>(
      `UPDATE voice_calls v SET status = 'placing', placing_at = now()
       FROM conversations c
       WHERE c.id = v.conversation_id AND v.id = (SELECT id FROM voice_calls WHERE status = 'pending' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING v.id, v.conversation_id, v.to_number, c.creator_email, c.context, v.purpose`,
    );
    const call = rows[0];
    if (!call) return false;
    const { allowedPrefixes, allowedRecipients, client, phoneNumberId, baseUrl, secret } = this.options;
    const demo = await isDemoConversation(this.db, call.conversation_id);
    const refused = !allowedPrefixes.some((prefix) => call.to_number.startsWith(prefix))
      ? "The number's country is not in VOICE_ALLOWED_PREFIXES"
      : demo
        ? await this.demoCallRefusal(call.to_number)
        : !isAllowedRecipient(allowedRecipients, call.creator_email)
          ? "The creator is not in MAIL_ALLOWED_RECIPIENTS"
          : null;
    if (refused) {
      await finishCall(this.db, call.id, { reason: refused, status: "failed" });
      return true;
    }
    try {
      const created = await client.createCall({
        phoneNumberId,
        customer: { number: call.to_number },
        assistant: assistantConfig({ baseUrl, callId: call.id, token: callToken(secret, call.id), context: call.context, purpose: call.purpose }),
      });
      await this.db.query("UPDATE voice_calls SET status = 'live', provider_call_id = $2 WHERE id = $1", [call.id, created.id]);
      await recordEvent(this.db, { type: "call_placed", conversationId: call.conversation_id, data: { callId: call.id } });
    } catch (err) {
      await finishCall(this.db, call.id, { reason: `Could not place the call: ${String(err)}`, status: "failed" });
    }
    return true;
  }

  /** Anyone with the demo link can enter a number, so each number is rung once a day and the demo has a daily total. */
  private async demoCallRefusal(toNumber: string): Promise<string | null> {
    const { rows } = await this.db.query<{ total: number; same: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE v.to_number = $1)::int AS same
       FROM voice_calls v JOIN conversations c ON c.id = v.conversation_id JOIN campaigns camp ON camp.id = c.campaign_id
       WHERE camp.demo AND v.status IN ('live','ended') AND v.created_at > now() - interval '24 hours'`,
      [toNumber],
    );
    const counts = rows[0] ?? { total: 0, same: 0 };
    if (counts.same > 0) return "The demo rings each number once a day";
    if (counts.total >= (this.options.maxDemoCallsPerDay ?? 10)) return "The demo's calls for today are used up";
    return null;
  }

  /**
   * Picks up calls whose end-of-call report never came. A call stuck in 'placing' means a process
   * died while dialling, so the phone may have rung: it is closed, never dialled again.
   */
  async reconcile(): Promise<void> {
    const { rows } = await this.db.query<{ id: string; status: string; provider_call_id: string | null }>(
      `SELECT id, status, provider_call_id FROM voice_calls
       WHERE (status = 'placing' AND placing_at < now() - interval '2 minutes')
          OR (status = 'live' AND placing_at < now() - ($1 * interval '1 second'))`,
      [MAX_CALL_SECONDS + 300],
    );
    for (const call of rows) {
      if (!call.provider_call_id) {
        await finishCall(this.db, call.id, { reason: "The process stopped while dialling", status: "failed" });
        continue;
      }
      const data = await this.options.client.getCall(call.provider_call_id);
      if (data.status === "ended") await finishCall(this.db, call.id, reportFrom(data));
    }
  }
}

/** Reads the same fields from an end-of-call report and from a call fetched afterwards. */
export function reportFrom(data: VapiCall) {
  const turns = data.artifact?.messages ?? data.messages ?? [];
  const transcript = turns
    .filter((m) => m.role === "user" || m.role === "bot" || m.role === "assistant")
    .map((m) => ({ role: m.role === "user" ? ("creator" as const) : ("agent" as const), text: (m.message ?? m.content ?? "").trim() }))
    .filter((m) => m.text);
  return { reason: data.endedReason ?? "unknown", status: "ended" as const, transcript, metrics: data.artifact?.performanceMetrics ?? null };
}

export function runVoiceCaller(caller: VoiceCaller, options: { idleMs: number; onError: (err: unknown) => void }): () => Promise<void> {
  let running = true;
  let lastReconcile = 0;
  const loop = (async () => {
    while (running) {
      try {
        if (Date.now() - lastReconcile > 60_000) {
          lastReconcile = Date.now();
          await caller.reconcile();
        }
        if (!(await caller.placeNext())) await new Promise((resolve) => setTimeout(resolve, options.idleMs));
      } catch (err) {
        options.onError(err);
        await new Promise((resolve) => setTimeout(resolve, options.idleMs));
      }
    }
  })();
  return async () => {
    running = false;
    await loop;
  };
}
