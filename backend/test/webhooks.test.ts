import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";

const SECRET = "test-webhook-secret-123";
const payload = JSON.stringify({ id: "evt_1", type: "email.received" });
const signature = (body: string, secret = SECRET) => createHmac("sha256", secret).update(body).digest("hex");

function setup() {
  let wakes = 0;
  const app = buildApp({ LOG_LEVEL: "silent" }, undefined, { secret: SECRET, onMail: () => { wakes += 1; } });
  return { app, wakes: () => wakes };
}
const post = (app: ReturnType<typeof setup>["app"], body: string, headers: Record<string, string>) =>
  app.inject({ method: "POST", url: "/webhooks/sendcomms", payload: body, headers: { "content-type": "application/json", ...headers } });

describe("SendComms webhook", () => {
  it("wakes the poller for a correctly signed message", async () => {
    const { app, wakes } = setup();
    const res = await post(app, payload, { "x-inboxi-signature": signature(payload) });
    expect(res.statusCode).toBe(200);
    expect(wakes()).toBe(1);
    await app.close();
  });

  it("checks the exact bytes, so reformatted JSON fails", async () => {
    const { app, wakes } = setup();
    const res = await post(app, JSON.stringify(JSON.parse(payload), null, 2), { "x-inboxi-signature": signature(payload) });
    expect(res.statusCode).toBe(401);
    expect(wakes()).toBe(0);
    await app.close();
  });

  it("refuses a missing or wrong signature", async () => {
    const { app, wakes } = setup();
    expect((await post(app, payload, {})).statusCode).toBe(401);
    expect((await post(app, payload, { "x-inboxi-signature": signature(payload, "wrong-secret-entirely") })).statusCode).toBe(401);
    expect((await post(app, payload, { "x-inboxi-signature": "abc" })).statusCode).toBe(401);
    expect(wakes()).toBe(0);
    await app.close();
  });

  it("does not exist unless a secret is configured", async () => {
    const app = buildApp({ LOG_LEVEL: "silent" });
    expect((await post(app, payload, { "x-inboxi-signature": signature(payload) })).statusCode).toBe(404);
    await app.close();
  });
});
