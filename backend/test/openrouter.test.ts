import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenRouterProvider } from "../llm/openrouter.js";
import type { ProviderError } from "../llm/provider.js";

const provider = new OpenRouterProvider("key");
const call = () => provider.complete({ model: "m", messages: [], maxTokens: 1 });

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers })));
}

async function failure(): Promise<ProviderError> {
  return call().then(
    () => {
      throw new Error("expected a failure");
    },
    (err: ProviderError) => err,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("OpenRouterProvider error classification", () => {
  it.each([
    [401, "Invalid key", "auth", "gateway"],
    [402, "Insufficient credits", "no_credits", "gateway"],
    [403, "Key disabled", "auth", "gateway"],
    [403, "Input flagged by moderation", "bad_request", "model"],
    [429, "Rate limit, slow down", "rate_limited", "model"],
    [429, "Spending quota exceeded", "quota", "model"],
    [503, "Upstream unavailable", "server_error", "model"],
    [404, "No endpoints found", "bad_request", "model"],
  ])("%i %s", async (status, message, kind, scope) => {
    respond(status, { error: { code: status, message } });
    expect(await failure()).toMatchObject({ kind, scope });
  });

  it("catches an upstream error inside a 200 response", async () => {
    respond(200, { error: { code: 502, message: "Provider returned error" } });
    expect(await failure()).toMatchObject({ kind: "server_error", scope: "model" });
  });

  it("treats an unreachable gateway as gateway-wide", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await failure()).toMatchObject({ kind: "network", scope: "gateway" });
  });

  it("treats an empty reply as invalid output", async () => {
    respond(200, { choices: [{ message: { content: null }, finish_reason: "length" }] });
    expect(await failure()).toMatchObject({ kind: "invalid_output", scope: "model" });
  });

  it("honours retry-after", async () => {
    respond(429, { error: { code: 429, message: "slow down" } }, { "retry-after": "7" });
    expect((await failure()).retryAfterMs).toBe(7000);
  });

  it("returns text, cost and the host that served it", async () => {
    respond(200, { model: "m", provider: "Host", choices: [{ message: { content: "{}" } }], usage: { cost: 0.5, prompt_tokens: 3, completion_tokens: 2 } });
    expect(await call()).toMatchObject({ text: "{}", upstream: "Host", costUsd: 0.5, inputTokens: 3, outputTokens: 2 });
  });
});
