import {
  ProviderError,
  type CompletionRequest,
  type CompletionResult,
  type ModelProvider,
} from "./provider.js";

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const QUOTA_PATTERN = /quota|spend|budget|limit exceeded|billing/i;

type OpenRouterResponse = {
  model?: string;
  provider?: string;
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
  usage?: { cost?: number; prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
  error?: { code?: number; message?: string };
};

export class OpenRouterProvider implements ModelProvider {
  constructor(private readonly apiKey: string) {}

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(toBody(request)),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch (err) {
      if (request.signal?.aborted) {
        throw new ProviderError("timeout", "model", `${request.model} timed out`);
      }
      throw new ProviderError("network", "gateway", `OpenRouter unreachable: ${String(err)}`);
    }

    const body = (await res.json().catch(() => ({}))) as OpenRouterResponse;
    // OpenRouter can return 200 with an upstream error in the body.
    const status = body.error?.code ?? res.status;
    if (status >= 400 || body.error) {
      throw classify(status, body.error?.message ?? res.statusText, res.headers.get("retry-after"));
    }

    const text = body.choices?.[0]?.message?.content ?? "";
    if (!text.trim()) {
      // Says why, because "empty" usually means thinking used the whole token allowance.
      const finish = body.choices?.[0]?.finish_reason ?? "unknown";
      const reasoning = body.usage?.completion_tokens_details?.reasoning_tokens;
      throw new ProviderError("invalid_output", "model", `${request.model} returned no content (finish: ${finish}${reasoning === undefined ? "" : `, ${reasoning} thinking tokens of ${request.maxTokens}`})`);
    }
    return {
      text,
      servedModel: body.model ?? request.model,
      upstream: body.provider ?? null,
      costUsd: body.usage?.cost ?? 0,
      inputTokens: body.usage?.prompt_tokens ?? 0,
      outputTokens: body.usage?.completion_tokens ?? 0,
      latencyMs: Date.now() - started,
    };
  }
}

function toBody(request: CompletionRequest) {
  const routing = {
    ...(request.schema ? { require_parameters: true } : {}),
    ...(request.hosts ? { order: request.hosts, allow_fallbacks: false } : {}),
  };
  return {
    model: request.model,
    messages: request.messages,
    max_tokens: request.maxTokens,
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(Object.keys(routing).length > 0 ? { provider: routing } : {}),
    ...(request.schema
      ? {
          response_format: {
            type: "json_schema",
            json_schema: { name: request.schema.name, strict: true, schema: request.schema.schema },
          },
        }
      : {}),
  };
}

function classify(status: number, message: string, retryAfter: string | null): ProviderError {
  const retryAfterMs = retryAfter && !Number.isNaN(Number(retryAfter)) ? Number(retryAfter) * 1000 : undefined;
  const detail = `${status}: ${message}`;
  if (status === 401) return new ProviderError("auth", "gateway", detail);
  // OpenRouter also returns 403 when one request is flagged by a model's moderation, which says
  // nothing about the account, so only a key problem counts as a gateway failure.
  if (status === 403) {
    return /moderation|flagged/i.test(message)
      ? new ProviderError("bad_request", "model", detail)
      : new ProviderError("auth", "gateway", detail);
  }
  if (status === 402) return new ProviderError("no_credits", "gateway", detail);
  if (status === 429) {
    const kind = QUOTA_PATTERN.test(message) ? "quota" : "rate_limited";
    return new ProviderError(kind, "model", detail, retryAfterMs);
  }
  if (status === 408) return new ProviderError("timeout", "model", detail);
  if (status >= 500) return new ProviderError("server_error", "model", detail);
  return new ProviderError("bad_request", "model", detail);
}
