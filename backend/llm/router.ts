import type { ZodType } from "zod";
import {
  ProviderError,
  type ChatMessage,
  type CompletionResult,
  type FailureKind,
  type ModelProvider,
} from "./provider.js";

export type Task = "draft" | "judge";
export type ModelChains = Record<Task, string[]>;

export type RouterEvent =
  | { type: "attempt_failed"; task: Task; model: string; kind: FailureKind; message: string }
  | { type: "failover"; task: Task; from: string; to: string; reason: FailureKind }
  | { type: "breaker_opened"; model: string; reason: FailureKind; cooldownMs: number }
  | { type: "breaker_closed"; model: string };

export type RouterOptions = {
  chains: ModelChains;
  hosts?: Record<string, string[]>;
  attemptTimeoutMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  quotaCooldownMs?: number;
  now?: () => number;
  onEvent?: (event: RouterEvent) => void;
};

/** Every model is out, or the gateway itself is. Hold the work; nothing is safe to send. */
export class AllModelsUnavailableError extends Error {
  constructor(
    readonly task: Task,
    readonly failures: { model: string; kind: FailureKind }[],
    readonly scope: "models" | "gateway",
  ) {
    super(`No model available for ${task} (${scope}): ${failures.map((f) => `${f.model}=${f.kind}`).join(", ")}`);
    this.name = "AllModelsUnavailableError";
  }
}

type Breaker = { failures: number; openUntil: number; lastReason?: FailureKind };

export type Routed<T> = {
  value: T;
  model: string;
  completion: CompletionResult;
  failedOverFrom: string[];
  /** Spend on attempts that failed validation, which still cost money. */
  wastedCostUsd: number;
};

export type RoutedRequest<T> = {
  task: Task;
  /** Built per model so each model gets its own tested prompt. */
  buildMessages: (model: string) => ChatMessage[];
  schema: { name: string; schema: Record<string, unknown> };
  parse: ZodType<T>;
  maxTokens: number;
  temperature?: number;
  /** The model this thread is already on. It stays there while it is healthy. */
  pinnedModel?: string | null;
};

export class ModelRouter {
  private readonly breakers = new Map<string, Breaker>();
  private readonly attemptTimeoutMs: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly quotaCooldownMs: number;
  private readonly now: () => number;
  private readonly emit: (event: RouterEvent) => void;

  constructor(
    private readonly provider: ModelProvider,
    private readonly options: RouterOptions,
  ) {
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? 30_000;
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.quotaCooldownMs = options.quotaCooldownMs ?? 300_000;
    this.now = options.now ?? Date.now;
    this.emit = options.onEvent ?? (() => {});
  }

  async complete<T>(request: RoutedRequest<T>): Promise<Routed<T>> {
    const candidates = this.candidates(request.task, request.pinnedModel);
    const failures: { model: string; kind: FailureKind }[] = [];
    const failedOverFrom: string[] = [];
    let wastedCostUsd = 0;

    for (const model of candidates) {
      if (!this.isAvailable(model)) continue;
      try {
        const hosts = this.options.hosts?.[model];
        const completion = await this.provider.complete({
          model,
          ...(hosts ? { hosts } : {}),
          messages: request.buildMessages(model),
          maxTokens: request.maxTokens,
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          schema: request.schema,
          signal: AbortSignal.timeout(this.attemptTimeoutMs),
        });
        const value = parseOutput(model, completion.text, request.parse, (cost) => (wastedCostUsd += cost), completion.costUsd);
        this.recordSuccess(model);
        return { value, model, completion, failedOverFrom, wastedCostUsd };
      } catch (err) {
        const failure = toProviderError(err);
        this.emit({ type: "attempt_failed", task: request.task, model, kind: failure.kind, message: failure.message });
        if (failure.scope === "gateway") {
          // Other models share this gateway, so trying them only adds delay. Model breakers stay
          // untouched, because no individual model is at fault.
          throw new AllModelsUnavailableError(request.task, [...failures, { model, kind: failure.kind }], "gateway");
        }
        this.recordFailure(model, failure);
        failures.push({ model, kind: failure.kind });
        failedOverFrom.push(model);
        const next = candidates[candidates.indexOf(model) + 1];
        if (next) this.emit({ type: "failover", task: request.task, from: model, to: next, reason: failure.kind });
      }
    }
    throw new AllModelsUnavailableError(request.task, failures, "models");
  }

  status() {
    const now = this.now();
    const models = new Set([...this.options.chains.draft, ...this.options.chains.judge]);
    return [...models].map((model) => {
      const breaker = this.breakers.get(model);
      const open = breaker !== undefined && breaker.openUntil > now;
      return {
        model,
        state: open ? "open" : breaker && breaker.openUntil > 0 ? "half_open" : "closed",
        consecutiveFailures: breaker?.failures ?? 0,
        lastFailure: breaker?.lastReason ?? null,
        retryInMs: open ? breaker.openUntil - now : 0,
      };
    });
  }

  private candidates(task: Task, pinned?: string | null): string[] {
    const chain = this.options.chains[task];
    if (!pinned) return chain;
    return [pinned, ...chain.filter((model) => model !== pinned)];
  }

  /**
   * After the cooldown every request may try the model, and one failure reopens it. Admitting a
   * single probe would send the rest of that burst to a fallback, and because threads stay pinned,
   * those creators would remain on the fallback long after the primary recovered.
   */
  private isAvailable(model: string): boolean {
    const breaker = this.breakers.get(model);
    return !breaker || breaker.openUntil <= this.now();
  }

  private recordSuccess(model: string): void {
    const breaker = this.breakers.get(model);
    if (!breaker) return;
    const wasOpen = breaker.openUntil > 0;
    this.breakers.delete(model);
    if (wasOpen) this.emit({ type: "breaker_closed", model });
  }

  private recordFailure(model: string, failure: ProviderError): void {
    const breaker: Breaker = this.breakers.get(model) ?? { failures: 0, openUntil: 0 };
    const wasRecovering = breaker.openUntil > 0;
    breaker.failures += 1;
    breaker.lastReason = failure.kind;
    this.breakers.set(model, breaker);

    const trips = failure.kind === "quota" || wasRecovering || breaker.failures >= this.failureThreshold;
    if (!trips) return;
    const cooldownMs =
      failure.retryAfterMs ?? (failure.kind === "quota" ? this.quotaCooldownMs : this.cooldownMs);
    breaker.openUntil = this.now() + cooldownMs;
    this.emit({ type: "breaker_opened", model, reason: failure.kind, cooldownMs });
  }
}

function parseOutput<T>(
  model: string,
  text: string,
  schema: ZodType<T>,
  addWaste: (cost: number) => void,
  cost: number,
): T {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    addWaste(cost);
    throw new ProviderError("invalid_output", "model", `${model} returned invalid JSON`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    addWaste(cost);
    throw new ProviderError("invalid_output", "model", `${model} output failed validation: ${parsed.error.message.slice(0, 200)}`);
  }
  return parsed.data;
}

function toProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  return new ProviderError("server_error", "model", err instanceof Error ? err.message : String(err));
}
