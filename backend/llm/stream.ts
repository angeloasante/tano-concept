import type { ChatMessage } from "./provider.js";

export type VoiceCandidate = { model: string; hosts?: string[] };

export type StreamRequest = {
  candidate: VoiceCandidate;
  messages: ChatMessage[];
  maxTokens: number;
  signal: AbortSignal;
};

/** Text pieces in order. Throws if the model fails, which the hedge treats as a loss. */
export type StreamModel = (request: StreamRequest) => AsyncGenerator<string>;

export type Hedged = { text: AsyncGenerator<string>; candidate: VoiceCandidate; firstTokenMs: number };

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";

export function openRouterStream(apiKey: string): StreamModel {
  return async function* ({ candidate, messages, maxTokens, signal }) {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: candidate.model,
        messages,
        stream: true,
        max_tokens: maxTokens,
        temperature: 0.4,
        // Reasoning spends the time a caller is waiting in silence.
        reasoning: { enabled: false },
        ...(candidate.hosts ? { provider: { order: candidate.hosts, allow_fallbacks: false } } : {}),
      }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`${candidate.model} returned ${res.status}`);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        const data = JSON.parse(line.slice(6)) as { error?: { message?: string }; choices?: { delta?: { content?: string | null } }[] };
        if (data.error) throw new Error(`${candidate.model}: ${data.error.message ?? "stream error"}`);
        const text = data.choices?.[0]?.delta?.content;
        if (text) yield text;
      }
    }
  };
}

/**
 * Starts the first model, and another each time hedgeMs passes without a word. The first to speak
 * wins and the rest are cancelled. A slow model costs a caller silence, where a spare request costs
 * a fraction of a penny, so this replaces the email router's wait-for-failure approach on calls.
 */
export async function hedgedStream(
  stream: StreamModel,
  candidates: VoiceCandidate[],
  input: { messages: ChatMessage[]; maxTokens: number; hedgeMs: number; signal: AbortSignal },
): Promise<Hedged> {
  const started = Date.now();
  const running: { controller: AbortController; first: Promise<number> }[] = [];
  const opened: { generator: AsyncGenerator<string>; first: string; candidate: VoiceCandidate }[] = [];

  const launch = (index: number) => {
    const candidate = candidates[index] as VoiceCandidate;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, input.signal]);
    const generator = stream({ candidate, messages: input.messages, maxTokens: input.maxTokens, signal });
    const first = generator.next().then((result) => {
      if (result.done) throw new Error(`${candidate.model} returned no text`);
      opened[index] = { generator, first: result.value, candidate };
      return index;
    });
    first.catch(() => {});
    running.push({ controller, first });
  };

  let next = 1;
  launch(0);
  for (;;) {
    let timer: NodeJS.Timeout | undefined;
    const hedge = next < candidates.length
      ? [new Promise<"hedge">((resolve) => { timer = setTimeout(() => resolve("hedge"), input.hedgeMs); })]
      : [];
    const outcome = await Promise.any<number | "hedge">([...running.map((r) => r.first), ...hedge]);
    clearTimeout(timer);
    if (outcome === "hedge") {
      launch(next);
      next += 1;
      continue;
    }
    running.forEach((r, index) => { if (index !== outcome) r.controller.abort(); });
    const winner = opened[outcome] as (typeof opened)[number];
    const text = async function* () {
      try {
        yield winner.first;
        yield* winner.generator;
      } finally {
        (running[outcome] as (typeof running)[number]).controller.abort();
      }
    };
    return { text: text(), candidate: winner.candidate, firstTokenMs: Date.now() - started };
  }
}
