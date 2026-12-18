import { describe, expect, it } from "vitest";
import { headerSender, isAutomated, parseHeaders, stripQuotedReply } from "../worker/inbox.js";
import { DeferredMailTransport, PermanentSendError, replySubject, type OutgoingMail } from "../worker/mail.js";
import { isAllowedRecipient, SendCommsClient, SendCommsMailTransport } from "../worker/sendcomms.js";


function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fn };
}

describe("the sender", () => {
  const sender = (from: string) => headerSender(parseHeaders(`From: ${from}\r\nSubject: Hi\r\n\r\nFrom: body@example.com`));

  it("comes from the From header", () => {
    expect(sender("dan@gmail.com")).toBe("dan@gmail.com");
    expect(sender("Dan Smith <DAN@Gmail.com>")).toBe("dan@gmail.com");
    expect(sender('"Smith, Dan" <dan@gmail.com>')).toBe("dan@gmail.com");
  });

  it("is refused when it is ambiguous, because DMARC may not apply to it", () => {
    expect(sender("a@x.com, b@y.com")).toBeNull();
    expect(sender("not an address")).toBeNull();
    expect(headerSender(parseHeaders("From: a@x.com\r\nFrom: b@y.com\r\n\r\nHi"))).toBeNull();
    expect(headerSender(parseHeaders("Subject: Hi\r\n\r\nFrom: body@example.com"))).toBeNull();
  });

  it("reads folded headers", () => {
    expect(headerSender(parseHeaders("From: Dan\r\n <dan@gmail.com>\r\n\r\nHi"))).toBe("dan@gmail.com");
  });
});

describe("automated mail", () => {
  const automated = (from: string, ...lines: string[]) => isAutomated(parseHeaders([`From: ${from}`, ...lines, "", "Hello"].join("\r\n")), from);

  it("recognises machines, so the agent cannot get into a loop with one", () => {
    expect(automated("x@y.com", "Auto-Submitted: auto-replied")).toBe(true);
    expect(automated("x@y.com", "Precedence: bulk")).toBe(true);
    expect(automated("x@y.com", "List-Id: <news.y.com>")).toBe(true);
    expect(automated("MAILER-DAEMON@y.com")).toBe(true);
  });

  it("leaves people alone", () => {
    expect(automated("x@y.com")).toBe(false);
    expect(automated("x@y.com", "Auto-Submitted: no")).toBe(false);
  });
});

describe("quoted replies", () => {
  it("keeps only what was just written", () => {
    expect(stripQuotedReply("Sounds good\r\n\r\nOn Sun, 1 Nov 2026 at 04:52, Agent <a@b.com> wrote:\r\n> Earlier\r\n> text")).toBe("Sounds good");
    expect(stripQuotedReply("Sounds good\n\nOn Sun, 1 Nov 2026 at 04:52, A Very Long Name <a@b.com>\nwrote:\n> Earlier")).toBe("Sounds good");
    expect(stripQuotedReply("Fine\n\n-----Original Message-----\nFrom: a")).toBe("Fine");
    expect(stripQuotedReply("Fine\n\nFrom: Agent\nSent: Sunday\nTo: me")).toBe("Fine");
    expect(stripQuotedReply("Fine\n> quoted\nThanks")).toBe("Fine\nThanks");
  });

  it("does not cut ordinary sentences", () => {
    expect(stripQuotedReply("On Monday I can film.\nI wrote: two reels.")).toBe("On Monday I can film.\nI wrote: two reels.");
  });
});

describe("SendComms transport", () => {
  const mail = { idempotencyKey: "key-1", recipient: "dan@example.com", body: "Hi", subject: "Re: Reels", inReplyTo: "<m@x>", references: "<a@x> <b@x>" };

  it("threads the reply and makes it safe to retry", async () => {
    const { calls, fn } = fakeFetch(202, { id: "e1", message_id: "<e1@x>", status: "queued" });
    const sent = await new SendCommsMailTransport(new SendCommsClient("agt_x", fn, "http://mail"), "agent@x.com", ["*"]).send(mail);
    expect(sent).toEqual({ providerId: "e1", messageId: "<e1@x>", replayed: false });
    const call = calls[0];
    expect(call?.url).toBe("http://mail/v1/emails");
    expect(call?.init.headers).toMatchObject({ "X-Api-Key": "agt_x", "Idempotency-Key": "key-1" });
    expect(JSON.parse(call?.init.body as string)).toEqual({ from: "agent@x.com", to: "dan@example.com", subject: "Re: Reels", text: "Hi", idempotency_key: "key-1", in_reply_to: "<m@x>", references: "<a@x> <b@x> <m@x>" });
  });

  it("does not put a malformed Message-ID from a sender into a header", async () => {
    const { calls, fn } = fakeFetch(202, { id: "e1" });
    const transport = new SendCommsMailTransport(new SendCommsClient("t", fn), "a@x.com", ["*"]);
    await transport.send({ ...mail, inReplyTo: "<a@x>\r\nBcc: victim@example.com" });
    const body = JSON.parse(calls[0]?.init.body as string);
    expect(body.in_reply_to).toBeUndefined();
    expect(body.references).toBeUndefined();
  });

  it("keeps only well-formed IDs in the reference chain", async () => {
    const { calls, fn } = fakeFetch(202, { id: "e1" });
    const transport = new SendCommsMailTransport(new SendCommsClient("t", fn), "a@x.com", ["*"]);
    await transport.send({ ...mail, references: "<ok@x> Bcc:victim@example.com" });
    expect(JSON.parse(calls[0]?.init.body as string).references).toBe("<ok@x> <m@x>");
  });

  it("passes attachments through", async () => {
    const { calls, fn } = fakeFetch(202, { id: "e1" });
    const attachments = [{ filename: "invite.ics", content: "QQ==", contentType: "text/calendar" }];
    await new SendCommsMailTransport(new SendCommsClient("t", fn), "a@x.com", ["*"]).send({ ...mail, attachments });
    expect(JSON.parse(calls[0]?.init.body as string).attachments).toEqual(attachments);
  });

  it("reports a replay, which means nothing new was sent", async () => {
    const { fn } = fakeFetch(202, { id: "e1", idempotent_replay: true });
    const sent = await new SendCommsMailTransport(new SendCommsClient("t", fn), "a@x.com", ["*"]).send(mail);
    expect(sent.replayed).toBe(true);
  });

  it("never contacts SendComms for a recipient outside the allowlist", async () => {
    const { calls, fn } = fakeFetch(202, { id: "e1" });
    const transport = new SendCommsMailTransport(new SendCommsClient("t", fn), "a@x.com", ["me@gmail.com", "@studio.com"]);
    await expect(transport.send(mail)).rejects.toBeInstanceOf(PermanentSendError);
    expect(calls).toHaveLength(0);
  });

  it("gives up on a bad request but keeps retrying a problem that can be fixed", async () => {
    const send = (status: number) => new SendCommsMailTransport(new SendCommsClient("t", fakeFetch(status, { error: "x" }).fn), "a@x.com", ["*"]).send(mail);
    await expect(send(400)).rejects.toBeInstanceOf(PermanentSendError);
    for (const status of [401, 403, 429, 500]) {
      const err = await send(status).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(PermanentSendError);
    }
  });

  it("matches the allowlist exactly", () => {
    expect(isAllowedRecipient(["@studio.com"], "Dan@STUDIO.com")).toBe(true);
    expect(isAllowedRecipient(["@studio.com"], "dan@notstudio.com")).toBe(false);
    expect(isAllowedRecipient(["me@gmail.com"], "me@gmail.com.evil.com")).toBe(false);
    expect(isAllowedRecipient(["*"], "anyone@x.com")).toBe(true);
    expect(isAllowedRecipient([], "anyone@x.com")).toBe(false);
  });

  it("does not stack Re: prefixes", () => {
    expect(replySubject("Re: Reels")).toBe("Re: Reels");
    expect(replySubject("RE: Reels")).toBe("RE: Reels");
    expect(replySubject("Reels")).toBe("Re: Reels");
    expect(replySubject(null)).toBe("Re: Your message");
  });
});

describe("before the mailbox connects", () => {
  const mail: OutgoingMail = { idempotencyKey: "k", recipient: "dan@example.com", body: "Hi", subject: "Reels" };

  it("fails in a way the queue retries, and sends once connected", async () => {
    const deferred = new DeferredMailTransport();
    await expect(deferred.send(mail)).rejects.not.toBeInstanceOf(PermanentSendError);
    await expect(deferred.wasDelivered("k")).rejects.toThrow("not connected");
    const sent: OutgoingMail[] = [];
    deferred.connect({ send: async (m) => { sent.push(m); return {}; }, wasDelivered: async () => true });
    await deferred.send(mail);
    expect(sent).toEqual([mail]);
    expect(await deferred.wasDelivered("k")).toBe(true);
  });
});

describe("reading the mailbox", () => {
  const message = { id: "m1", direction: "received", received_at: "2026-12-18T06:30:00Z" };

  it("follows a cursor sent as a number, which SendComms does once a mailbox passes one page", async () => {
    const fake = fakeFetch(200, { messages: [message], next_cursor: 1797575195151 });
    const page = await new SendCommsClient("token", fake.fn).listMessages("agent@example.com");
    expect(page.next_cursor).toBe("1797575195151");
    expect(page.messages).toHaveLength(1);
  });

  it("still accepts a string cursor, or none on the last page", async () => {
    expect((await new SendCommsClient("token", fakeFetch(200, { messages: [], next_cursor: "abc" }).fn).listMessages("a@example.com")).next_cursor).toBe("abc");
    expect((await new SendCommsClient("token", fakeFetch(200, { messages: [], next_cursor: null }).fn).listMessages("a@example.com")).next_cursor).toBeNull();
  });
});
