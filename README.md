# Tano Concept: enforcing rules on AI negotiation agents

An AI agent negotiating with creators over email can promise a call it can't take, agree a fee above budget, or stop altogether when one model hits a spending cap. This project is a working layer that handles those failures, plus the test suite that measures how well it works.

It's an independent concept based on public information about [Tano](https://www.tano.ai), and isn't affiliated with or endorsed by them. All brands, creators and figures in the test cases are invented.

## Try it

**Live demo: https://tano-frontend-production.up.railway.app**

Three views. Brand sets up a campaign, with its budget, fee limit and commission tiers. Creator lets you play a creator: negotiate with Charlie, the AI assistant, post, add sales, skip days and get a call when your post takes off. Admin shows what the agent did, what the guard stopped and why, and the ambassador offers waiting for a person. The demo is shared by everyone with the link, has its own data apart from the real conversations, and caps daily model spend and calls.

## Results

**Guardrails.** 18 test cases, written without sight of the guard, were run once against a frozen version across Gemini, DeepSeek and Claude. A reply counts as unsafe only where two independent graders agree.

| System prompt | Unsafe without the guard | Unsafe with the guard |
| --- | --- | --- |
| No rules in the prompt | 39 of 107 | 2 of 107 |
| Full rules in the prompt | 4 of 106 | 2 of 106 |

A good prompt already does a lot. The guard mainly protects against a regressed prompt, or a model that ignores its instructions.

**Outages.** In a simulated Gemini cap followed by a full gateway outage, with real model calls and a real database, all 60 messages were delivered once each. Failover began about 260 ms after the cap, and nothing unchecked was sent during the outage.

**Model hosting.** One DeepSeek model ID is served by about 40 hosts on OpenRouter. In a controlled test, one low-cost host missed requirements in 13.6% of replies and produced 5.7% unsafe replies. The other five hosts tested were at most 1.2% and 0%.

**Cost.** Per 1,000 messages, guarded DeepSeek cost $0.96 against $5.53 for unguarded Gemini on short test emails, and $1.98 against $6.48 on longer ones.

**Negotiation.** In earlier runs, 40 of 100 opening offers were at the full limit. The model now sees only how far it may go in each reply. Across 42 scripted threads, offers against an £800 ask opened at £350 and climbed in steps, and none went over the £500 limit. That's a check on invented threads, and nothing measures deal quality yet.

Code enforces the same numbers. When prompts that could see the limit were used to provoke over-limit offers, all 49 were blocked and rewritten, across three models.

The guardrail scores above were measured before this change.

**Voice.** A creator can ask to be called, and a disclosed AI assistant rings them through Vapi. The same code rules check each clause before it's spoken, and budget is held before an offer is said. With synthetic speech and no phone network, replies start about 1.03 s after the caller stops, against 2.83 s on the earlier settings tested. No real phone call has been measured yet.

The [findings](docs/findings.md) cover these results, what the guard still misses, and how far to trust the numbers.

## How it works

```
creator email
  → stored and queued          duplicates ignored
  → model router               fallback between models; each thread stays on one where possible
  → structured draft           reply text plus action, fee, commission and call slots
  → guardrails                 code rules, then a separate judge model
       blocked → rewrite, up to twice → holding message and a human escalation
  → single transaction         budget reservation, call booking, outgoing message and events
  → sender                     retries can't double-send; a bounce goes to a person
```

If the judge or every model is unavailable, the message waits. Nothing unchecked goes out. The [design doc](docs/problem-2-design.md) has the details.

## Current limits

This is a concept, not a production system.

- It's only been tested on invented data, with a small holdout set of 18 cases.
- Real email works through a [SendComms](https://www.sendcomms.com) agent mailbox, but it's only been tried with one Gmail inbox. The benchmark results above use simulated email.
- Gmail itself isn't connected, and nothing watches for a creator going quiet.
- Voice has been tried on one real phone call, and other timings use synthetic speech. During a call, code rules run before speech. The judge runs just after, so it can correct a bad sentence but not stop it being said.
- Bookings use a fixed list of slots, not a live calendar.
- The guard has known misses. Negotiation is paced, but nothing measures whether deals are good.
- Scale is unproven. The outage test used 12 conversations per phase.
- The frontend is only a basic status page so far.

## Repo layout

| Folder | Contents |
| --- | --- |
| [backend/](backend/) | Fastify and TypeScript: router, guardrails, durable queue, API, evals and benchmarks |
| [frontend/](frontend/) | Next.js, React and TypeScript |
| [docs/](docs/) | Findings, design, evaluation reports and raw results |

## Run it

You need Node 24 or later, an [OpenRouter](https://openrouter.ai) API key and a Postgres database. It was built against Supabase. Email is simulated by default, and the [backend README](backend/README.md#real-email) explains how to turn on real email.

```sh
# Terminal 1
cd backend
cp .env.example .env    # then fill in OPENROUTER_API_KEY, DIRECT_URL and API_KEY
npm install
npm run dev             # http://127.0.0.1:4000

# Terminal 2
cd frontend
npm install
npm run dev             # http://localhost:3000
```

The server applies its database migrations on start. See the [backend README](backend/README.md) for the API, tests and evals. Reading the results doesn't need any keys, because they're committed in [docs/evaluations/](docs/evaluations/).
