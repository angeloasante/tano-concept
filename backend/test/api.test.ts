import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import type { Db } from "../db/pool.js";
import { FaultInjectingProvider } from "../llm/faults.js";
import { ModelRouter } from "../llm/router.js";

const API_KEY = "test-key-at-least-16";
const auth = { authorization: `Bearer ${API_KEY}` };

function makeApp(withFaults: boolean) {
  const faults = new FaultInjectingProvider({ complete: async () => { throw new Error("unused"); } });
  const router = new ModelRouter(faults, { chains: { draft: ["a"], judge: ["j"] } });
  return { faults, app: buildApp({ LOG_LEVEL: "silent" }, { db: {} as Db, router, apiKey: API_KEY, ...(withFaults ? { faults } : {}) }) };
}

describe("API", () => {
  it("leaves /health open and requires a key elsewhere", async () => {
    const { app } = makeApp(false);
    expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/router/status" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/router/status", headers: { authorization: "Bearer wrong" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/router/status", headers: auth })).statusCode).toBe(200);
    await app.close();
  });

  it("rejects invalid bodies", async () => {
    const { app } = makeApp(false);
    const res = await app.inject({ method: "POST", url: "/inbound", headers: auth, payload: { conversationId: "nope" } });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("only exposes the fault route when fault injection is on", async () => {
    const off = makeApp(false);
    expect((await off.app.inject({ method: "POST", url: "/admin/faults", headers: auth, payload: {} })).statusCode).toBe(404);
    await off.app.close();

    const on = makeApp(true);
    const res = await on.app.inject({ method: "POST", url: "/admin/faults", headers: auth, payload: { model: "a", fault: "quota" } });
    expect(res.statusCode).toBe(200);
    expect(on.faults.faults().models).toEqual({ a: "quota" });
    await on.app.close();
  });
});
