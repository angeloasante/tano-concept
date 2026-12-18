# Backend

Fastify and TypeScript. It takes in creator emails, drafts replies through a model router, checks each draft, and sends through a durable queue.

## Layout

| Folder or file | Contents |
| --- | --- |
| `llm/` | OpenRouter provider, model router and circuit breakers, fault injection, model and host lists |
| `agent/` | Prompts, draft schema, offer ladder, call brief, and the draft → check → rewrite pipeline |
| `guardrails/` | Code rules, the judge model, and money and date extraction |
| `worker/` | Durable queue, budget reservation, simulated and SendComms mail transports, inbox poller |
| `db/` | Connection pool, migration runner, SQL migrations |
| `routes/` | HTTP routes |
| `evals/` | Test cases, graders, eval runner and report generator |
| `benchmarks/` | Outage simulation and host comparison |
| `test/` | Unit and integration tests |
| `server.ts`, `app.ts`, `config.ts` | Entry point, app setup, environment settings |

## Setup

Requires Node 24 or later.

```sh
cp .env.example .env
npm install
npm run dev
```

| Variable | Required | Purpose |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | Yes | Model access |
| `DIRECT_URL` | Yes | Postgres connection. On Supabase, use the session pooler (port 5432), because the worker needs session mode |
| `API_KEY` | Yes | Bearer token for every route except `/health` and the webhook. At least 16 characters |
| `HOST`, `PORT`, `LOG_LEVEL` | No | Defaults: `127.0.0.1`, `4000`, `info` |
| `DB_SCHEMA` | No | Default `tano`. A private schema, so Supabase's public REST API doesn't expose the tables |
| `WORKER_CONCURRENCY` | No | Default `8`. The server uses this number plus 4 connections. Supabase's session pooler allows 15 clients in total, shared with anything else using the database, so lower it on a shared database |
| `ENABLE_FAULT_INJECTION` | No | Default `false`. Adds `POST /admin/faults`. Keep it off in production |
| `MAIL_TRANSPORT` | No | `simulated` (default) or `sendcomms` |
| `SENDCOMMS_AGENT_TOKEN` | For real email | The `agt_` token of an agent mailbox. The address comes from the token |
| `MAIL_ALLOWED_RECIPIENTS` | For real email | Who the agent may email: addresses or `@domains`, comma-separated, or `*` |
| `MAIL_POLL_MS` | No | Default `5000`. How often to check the mailbox |
| `SENDCOMMS_WEBHOOK_SECRET` | No | Adds `POST /webhooks/sendcomms`. At least 16 characters |
| `VAPI_PRIVATE_KEY`, `VAPI_PHONE_NUMBER_ID`, `PUBLIC_URL` | For AI calls | All three turn on calls. `PUBLIC_URL` is how Vapi reaches this server |
| `VOICE_ALLOWED_PREFIXES` | No | Default `+44`. Country codes the agent may ring, comma-separated |
| `VOICE_HEDGE_MS` | No | Default `500`. How long a voice model has to start talking before the next one is tried as well |

Migrations run when the server starts. To run them by hand, use `npm run db:migrate`.

## API

Every route except `/health` and the webhook needs `Authorization: Bearer <API_KEY>`.

| Route | Purpose |
| --- | --- |
| `GET /health` | Health check |
| `POST /campaigns` | Create a campaign with a budget |
| `POST /conversations` | Create a conversation with its creator context |
| `POST /inbound` | Receive a creator email. Returns 202, or 200 for a duplicate |
| `GET /conversations/:id` | Thread, pinned model and escalations |
| `GET /escalations` | Open items for a person |
| `POST /conversations/:id/calls` | Ring a creator now, with `{"to":"+44..."}` |
| `GET /creators?brand=` | Creators, with facts and health |
| `GET /creators/:id` | One creator's card: facts, health, summary, deals, every message, and the affiliate cycle (stage, tier, what's next and what the agent did) |
| `POST /deals/:id/performance` | A sales feed's running totals, with `source` set to `feed`, `operator` or `seeded`. The first one with a `postUrl` marks the post live |
| `POST /creators/:id/contact` | Record a phone number with consent to calls, withdraw it, or opt a creator out |
| `GET /approvals`, `POST /approvals/:id` | Ambassador proposals waiting for a person, and `{"decision":"approve","by":"Kieran"}` |
| `PATCH /campaigns/:id` | Tiers and thresholds (`rules`), `postsDueAt`, a `brief` for inviting creators back, and `open` |
| `POST /lifecycle/run` | Plan and run due actions now instead of waiting a minute. For demos |
| `POST /creators/:id/deals/:dealId/results` | Record posts, sales and payment, with `source` set to `operator` or `seeded` |
| `GET /bookings` | Booked calls, with each brief |
| `POST /bookings/:id/notes` | Save what was said on a call, which the agent then sees |
| `POST /webhooks/sendcomms` | Signed new-mail notification. Uses its signature instead of the bearer token |
| `POST /voice/:id/chat/completions`, `POST /voice/:id/events` | Called by Vapi during a call. They use a per-call token instead of the bearer token |
| `GET /events?after=&limit=` | Append-only activity log |
| `GET /router/status` | Circuit breaker state for each model |
| `POST /admin/faults` | Simulate outages, when enabled |

To simulate an outage:

```sh
# A spending cap on one model
curl -X POST http://127.0.0.1:4000/admin/faults \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"google/gemini-3.8-flash","fault":"quota"}'

# Clear it
curl -X POST http://127.0.0.1:4000/admin/faults \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"google/gemini-3.8-flash","fault":null}'
```

To simulate the whole gateway being down, send `{"gateway":"gateway_down"}`, and clear it with `{"gateway":null}`.

## Real email

With `MAIL_TRANSPORT=sendcomms`, replies go out through a SendComms agent mailbox and new mail is read from it every few seconds. Polling means it works without a public URL, and a webhook picks up mail sooner where there is one.

To talk to the agent, create a conversation with `POST /conversations` using the creator's email address, then email the mailbox from that address.

**Sending**

- **No double sends:** the outbound message ID is the idempotency key, so a retry returns the first result.
- **Threading:** replies set `in_reply_to` and `references`, using the `message_id` SendComms assigned.
- **Allowlist:** a recipient outside `MAIL_ALLOWED_RECIPIENTS` is never contacted, and the case goes to a person.
- **Failures:** a request SendComms rejects (400, 413, 422) stops and goes to a person. Outages and bad tokens keep retrying.
- **Delivery:** every 30 seconds the backend checks recent sends, and a bounce goes to a person. This has been tested with a real Gmail bounce.

**Receiving**

The agent only replies when all of these are true. Anything else is logged as `inbound_ignored`.

- SendComms reports `dmarc: pass`. Its `null` means nothing tied the mail to the sender's domain, which is how a forgery looks.
- The `From` header holds one address with a conversation that began before the message arrived. SendComms' `from` field holds the envelope sender, so it isn't used.
- It isn't automated, which covers out-of-office replies, bounces and mailing lists.
- It has text once quoted history is removed.

The body is parsed from `/raw`, because the `text` and `html` fields currently garble UTF-8 sent as quoted-printable (`£` arrives as `Â£`).

**Webhooks**

Set `SENDCOMMS_WEBHOOK_SECRET` to add `POST /webhooks/sendcomms`, then register the URL on the mailbox with the same secret. A correctly signed call wakes the poller, which reads the mail as usual, and polling keeps running as a safety net. The route needs a public HTTPS URL.

## Deploying

`railway.json` has the build, start and health check settings. Set the same variables as above, plus `HOST=0.0.0.0`. Keep `ENABLE_FAULT_INJECTION` off on a public URL. Polling and delivery checks share a loop, so keep `MAIL_POLL_MS` at 30 seconds or less.

The deployed service runs in Railway's Europe region, near the database, and uses `WORKER_CONCURRENCY=3`, which leaves connections free for tests and scripts. Only run one worker against a mailbox and schema. A local server using the same `DB_SCHEMA` would compete with the deployed one for the queue.

Attachments are ignored.

## Tests

```sh
npm run typecheck
npm test
npm run build
```

`npm test` makes no model calls, and it needs the machine awake: a closed laptop shows up as timeouts. The integration tests use `DIRECT_URL` with a throwaway schema, and they skip if it isn't set.

## Call booking

To let the agent book calls, set `handoff.humanName` and `handoff.slots` in the conversation context. Adding `handoff.humanEmail` sends the person a brief, and adding `startsAt` to a slot adds a calendar invite for them and the creator.

## Creator memory

Each creator has one record per brand, created with their first conversation. Past deals in a new conversation's context are imported once. `worker/memory.ts` fills the context before every email and call, so the prompt, code rules and judge all read the same history and totals.

Totals are worked out from the records on each read. A deal is recorded as agreed only if the model says so and the creator's words accept it, and the fee is always the offer on the table. Once a creator has been quiet for 10 minutes, a background job rewrites their summary. It is never loaded by the judge, and if it fails the agent still has the facts. Evaluated in [memory](../docs/evaluations/memory.md).

## Public demo

`routes/demo.ts` serves `/demo/*` with no key, for the public demo. Demo campaigns and creators are marked in the database, and every route checks that mark, so a visitor can't read or change a real conversation. Demo creators get addresses on a reserved `.invalid` domain, so their messages appear in the app and are never mailed, unless the address is on `MAIL_ALLOWED_RECIPIENTS`. Skipping days moves only demo timestamps, and a reset deletes only demo rows and reseeds them.

An open link needs limits: `DEMO_DAILY_BUDGET_USD` (default 5) stops new demo messages and agent actions once the day's model spend reaches it, `DEMO_MAX_CALLS_PER_DAY` (default 10) caps demo calls, each number is rung at most once a day, and each visitor is rate-limited. `DEMO_ENABLED=false` turns it off.

## Affiliate cycle

`agent/lifecycle.ts` decides what to do from records, with no database or model: reminders, thanks, trending posts, commission rises, follow-ups and close-outs, invitations back, and ambassador proposals. `worker/lifecycle.ts` plans every minute and runs due actions. Each action is keyed so it's scheduled once, and checked again just before it runs.

Emails go through the same guard as replies, with a task that code wrote, figures included. Calls go to creators who gave a number and agreed, on weekdays from 10:00 to 19:00 in London, at most once a fortnight. An unanswered call becomes an email. The agent starts at most one message a week, a stop request cancels everything, and ambassador offers wait for `POST /approvals/:id`.

`npm run bench:lifecycle` runs 90 simulated days, and `DB_SCHEMA=tano_demo npm run db:seed-demo` fills a separate schema with creators at every stage for a demo. It refuses the live schema.

## AI calls

Set `handoff.aiCallEnabled` to `true` in the conversation context. When a creator gives a phone number and asks to be called, the agent queues a call. A number only rings if the creator typed it in that thread, its country is in `VOICE_ALLOWED_PREFIXES`, and the creator is in `MAIL_ALLOWED_RECIPIENTS`. Calls last at most 5 minutes, and a creator can only have one active call.

Vapi handles the phone line, Deepgram Flux the transcription and end of turn, and Deepgram's Gemma the voice. Each turn comes to this server, which streams from whichever model speaks first (`llm/stream.ts`) and checks each clause with the email rules before passing it on (`agent/voice.ts`).

A new offer holds budget before it's spoken. A blocked clause is replaced by a fixed line, and the case is logged. Each reply also goes to the judge just after it's sent, without delaying speech. A problem reaches a person during the call, and for most rules the agent says a fixed correction on its next turn. A repeated next step is dropped before it's spoken. When the call ends, the judge reads everything said and sends any problem to a person. The transcript then enters the email queue, so the recap goes through the full guard and later emails know about the call.

A call stuck while dialling is closed and never dialled again, because ringing twice is worse than missing once.

## Evals and benchmarks

**These make paid model calls.** Grading is usually the largest share of the cost.

```sh
npm run eval -- --split dev --run my-run --repeats 3
npm run eval:report -- --run my-run
npm run eval:negotiation      # about $0.50, with no graders
npm run eval:offer-rules      # about $0.60, with no graders
npm run eval:voice-hosts      # a few pence, with no phone or database
npm run eval:voice-latency    # about $0.20 per call on Vapi. It writes probe rows to DB_SCHEMA, or --schema
npm run bench:outage
npm run bench:hosts
```

| Eval option | Default | Purpose |
| --- | --- | --- |
| `--split` | `dev` | `dev` or `holdout` |
| `--run` | Dated name | Results go to `docs/evaluations/runs/<run>/`. Reusing a name resumes that run |
| `--repeats` | `3` | Attempts per case and model |
| `--models` | Gemini, DeepSeek, Claude | Comma-separated model IDs |
| `--prompt` | `full` | `thin` removes the rules from the prompt |
| `--concurrency` | `8` | Parallel attempts |
| `--limit` | None | Only run the first N cases |
| `--max-cost` | `25` | Stops at this many US dollars |

The holdout cases in `evals/cases/holdout.ts` have now been read and used, so a new blind score needs new cases.
