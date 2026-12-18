import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";

export type WebhookDeps = { secret: string; onMail: () => void };

export function validSignature(secret: string, rawBody: Buffer, signature: unknown): boolean {
  if (typeof signature !== "string") return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/**
 * A signed notification only wakes the poller. The mail itself is still read from the mailbox, so
 * there is one way in for every message and a replayed or out-of-order webhook changes nothing.
 */
export const webhookRoutes =
  (deps: WebhookDeps): FastifyPluginAsync =>
  async (app) => {
    // The signature covers the exact bytes, so the body must not be parsed and re-serialised first.
    app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

    app.post("/webhooks/sendcomms", async (request, reply) => {
      if (!validSignature(deps.secret, request.body as Buffer, request.headers["x-inboxi-signature"])) {
        return reply.code(401).send({ error: "Invalid signature" });
      }
      deps.onMail();
      return { received: true };
    });
  };
