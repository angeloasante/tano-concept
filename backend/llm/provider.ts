export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type CompletionRequest = {
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  temperature?: number;
  schema?: { name: string; schema: Record<string, unknown> };
  /** Restricts the request to these hosts. The same model can behave differently across hosts. */
  hosts?: string[];
  signal?: AbortSignal;
};

export type CompletionResult = {
  text: string;
  servedModel: string;
  upstream: string | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
};

export interface ModelProvider {
  complete(request: CompletionRequest): Promise<CompletionResult>;
}

/**
 * scope "model": this model is unhappy; another model may work.
 * scope "gateway": every model shares this failure, so switching models cannot help.
 */
export type FailureKind =
  | "quota"
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "bad_request"
  | "invalid_output"
  | "auth"
  | "no_credits"
  | "network";

export class ProviderError extends Error {
  constructor(
    readonly kind: FailureKind,
    readonly scope: "model" | "gateway",
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
