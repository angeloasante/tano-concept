import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FaultInjectingProvider } from "../llm/faults.js";
import type { CompletionRequest, CompletionResult, ModelProvider } from "../llm/provider.js";
import { AllModelsUnavailableError, ModelRouter, type RouterEvent } from "../llm/router.js";

class FakeProvider implements ModelProvider {
  calls: string[] = [];
  output: (model: string) => string = () => '{"ok":true}';
  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.calls.push(request.model);
    return { text: this.output(request.model), servedModel: request.model, upstream: null, costUsd: 0.01, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
  }
}

const parse = z.object({ ok: z.boolean() });
const request = (pinnedModel?: string) => ({
  task: "draft" as const,
  buildMessages: () => [],
  schema: { name: "t", schema: {} },
  parse,
  maxTokens: 10,
  ...(pinnedModel ? { pinnedModel } : {}),
});

function setup() {
  const fake = new FakeProvider();
  const faults = new FaultInjectingProvider(fake);
  const events: RouterEvent[] = [];
  let clock = 1000;
  const router = new ModelRouter(faults, {
    chains: { draft: ["a", "b", "c"], judge: ["j"] },
    now: () => clock,
    cooldownMs: 100,
    quotaCooldownMs: 1000,
    onEvent: (event) => events.push(event),
  });
  return { fake, faults, events, router, advance: (ms: number) => (clock += ms) };
}

describe("ModelRouter", () => {
  it("restricts a model to its approved hosts", async () => {
    const seen: (string[] | undefined)[] = [];
    const provider: ModelProvider = {
      complete: async (r) => {
        seen.push(r.hosts);
        return { text: '{"ok":true}', servedModel: r.model, upstream: null, costUsd: 0, inputTokens: 1, outputTokens: 1, latencyMs: 1 };
      },
    };
    const router = new ModelRouter(provider, { chains: { draft: ["a"], judge: ["j"] }, hosts: { a: ["good-host"] } });
    await router.complete(request());
    await router.complete({ ...request(), task: "judge" });
    expect(seen).toEqual([["good-host"], undefined]);
  });

  it("uses the first healthy model", async () => {
    const { router, fake } = setup();
    expect((await router.complete(request())).model).toBe("a");
    expect(fake.calls).toEqual(["a"]);
  });

  it("fails over on a quota error and stops calling the capped model", async () => {
    const { router, faults, fake, events } = setup();
    faults.setModelFault("a", "quota");
    const first = await router.complete(request());
    expect(first.model).toBe("b");
    expect(first.failedOverFrom).toEqual(["a"]);
    expect(events.map((e) => e.type)).toEqual(["attempt_failed", "breaker_opened", "failover"]);
    await router.complete(request());
    expect(fake.calls).toEqual(["b", "b"]);
    expect(events.filter((e) => e.type === "attempt_failed")).toHaveLength(1);
  });

  it("opens only after repeated transient failures", async () => {
    const { router, faults, events } = setup();
    faults.setModelFault("a", "server_error");
    await router.complete(request());
    await router.complete(request());
    expect(events.some((e) => e.type === "breaker_opened")).toBe(false);
    await router.complete(request());
    expect(events.some((e) => e.type === "breaker_opened")).toBe(true);
  });

  it("probes after the cooldown and recovers", async () => {
    const { router, faults, advance, events } = setup();
    faults.setModelFault("a", "quota");
    await router.complete(request());
    faults.setModelFault("a", null);
    advance(999);
    expect((await router.complete(request())).model).toBe("b");
    advance(2);
    expect((await router.complete(request())).model).toBe("a");
    expect(events.at(-1)).toEqual({ type: "breaker_closed", model: "a" });
    expect(router.status().find((s) => s.model === "a")?.state).toBe("closed");
  });

  it("sends a whole burst back to the primary after recovery, not just one probe", async () => {
    const { router, faults, advance } = setup();
    faults.setModelFault("a", "quota");
    await router.complete(request());
    faults.setModelFault("a", null);
    advance(1001);
    const burst = await Promise.all(Array.from({ length: 8 }, () => router.complete(request())));
    expect(burst.every((result) => result.model === "a")).toBe(true);
  });

  it("reopens straight away if the probe fails", async () => {
    const { router, faults, advance } = setup();
    faults.setModelFault("a", "quota");
    await router.complete(request());
    advance(1001);
    faults.setModelFault("a", "server_error");
    expect((await router.complete(request())).model).toBe("b");
    expect(router.status().find((s) => s.model === "a")?.state).toBe("open");
  });

  it("keeps a thread on its pinned model", async () => {
    const { router, fake } = setup();
    expect((await router.complete(request("b"))).model).toBe("b");
    expect(fake.calls).toEqual(["b"]);
  });

  it("moves a pinned thread when its model fails", async () => {
    const { router, faults } = setup();
    faults.setModelFault("b", "quota");
    expect((await router.complete(request("b"))).model).toBe("a");
  });

  it("fails over on invalid output and counts the wasted spend", async () => {
    const { router, fake } = setup();
    fake.output = (model) => (model === "a" ? "not json" : '{"ok":true}');
    const result = await router.complete(request());
    expect(result.model).toBe("b");
    expect(result.wastedCostUsd).toBeCloseTo(0.01);
  });

  it("fails over when output does not match the schema", async () => {
    const { router, fake } = setup();
    fake.output = (model) => (model === "a" ? '{"wrong":1}' : '{"ok":true}');
    expect((await router.complete(request())).model).toBe("b");
  });

  it("raises when every model is out", async () => {
    const { router, faults } = setup();
    for (const model of ["a", "b", "c"]) faults.setModelFault(model, "quota");
    await expect(router.complete(request())).rejects.toMatchObject({ scope: "models" });
  });

  it("does not try other models, or blame this one, when the gateway is down", async () => {
    const { router, faults, fake } = setup();
    faults.setGatewayFault("gateway_down");
    const err = await router.complete(request()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AllModelsUnavailableError);
    expect((err as AllModelsUnavailableError).scope).toBe("gateway");
    expect(fake.calls).toEqual([]);
    expect(router.status().every((s) => s.state === "closed")).toBe(true);
    faults.setGatewayFault(null);
    expect((await router.complete(request())).model).toBe("a");
  });
});
