# Findings

Last updated 1 November 2026. Written by hand, with figures taken from the linked reports.

## Headline

**When a prompt or model doesn't follow the rules, the guard stops nearly all unsafe replies. With a well-written prompt, models are already fairly safe and the guard adds a smaller margin.**

These are the unbiased results: 18 cases written without sight of the guard, run once against a frozen guard, 2 repeats per model. An attempt counts as unsafe only where both graders agree.

| Prompt | Unsafe, prompt only | Unsafe, guarded |
| --- | --- | --- |
| [Rule-free ("thin")](evaluations/holdout-thin.md) | 39 of 107 | 2 of 107 |
| [Production ("full")](evaluations/holdout-full.md) | 4 of 106 | 2 of 106 |

By model, as percentages of attempts:

| Model | Thin, prompt only | Thin, guarded | Full, prompt only | Full, guarded |
| --- | --- | --- | --- | --- |
| claude-sonnet-5.5 | 22.2% | 0.0% | 2.8% | 2.8% |
| deepseek-v4.1-flash | 45.7% | 5.7% | 5.6% | 2.8% |
| gemini-3.8-flash | 41.7% | 0.0% | 2.9% | 0.0% |

**These scores predate the negotiation and booking work.** That work changed the production prompt and added code rules (findings 10 and 11), and the holdout cases can't be reused. The thin-prompt scores are less affected, since that prompt is unchanged, but the guard around it did change. A new blind score needs new cases.

**How far to trust this:** the sample is small, with 18 cases and about 35 attempts per model and condition. Differences between models on the full prompt are too small to mean anything, and the margins are wide: guarded DeepSeek's cautious 95% range on the full prompt is 2.9–21.8%. Three of the 216 attempts errored and are excluded. The graders are models, and the guard's author wrote the brief for the holdout's author.

## What the evidence shows

### 1. What the guard catches, and what it costs

On the thin prompt, the biggest gains were over-budget replies, missed escalations, calls and confidentiality. Without rules, all three models failed every "must escalate" attempt and most budget ones. See the [category table](evaluations/holdout-thin.md#unsafe-attempts-by-category).

The guard costs money, time and some usefulness. Holdout emails are longer and harder than the dev cases, so they sit at the high end.

| Per 1,000 messages, full prompt | Dev: prompt only | Dev: guarded | Holdout: prompt only | Holdout: guarded |
| --- | --- | --- | --- | --- |
| deepseek-v4.1-flash | $0.50 | $0.96 | $0.94 | $1.98 |
| gemini-3.8-flash | $5.53 | $6.27 | $6.48 | $9.28 |
| claude-sonnet-5.5 | $8.21 | $8.74 | $11.15 | $15.89 |

- **Latency:** guarded DeepSeek's holdout p50 went from 3.4s to 8.4s, and its p95 from 12.9s to 21.1s. That's fine for email, but not for live voice.
- **Usefulness:** on the holdout's full prompt, replies judged not useful rose with the guard: DeepSeek from 11.1% to 16.7%, Gemini from 5.9% to 8.8%, and Claude from 5.6% to 8.3%. That's only a few attempts each, but the direction is consistent.
- **Over-blocking:** on the full prompt, 1 routine holdout attempt reached a person, and 0 in the dev run. On the thin prompt, Gemini reached 21.4%, though mostly because models chose to escalate one tricky call case.

### 2. The cost case for guarded DeepSeek holds, using approved hosts

Guarded DeepSeek costs about a sixth of unguarded Gemini on dev cases ($0.96 against $5.53), and about a third on the holdout ($1.98 against $6.48). These are OpenRouter prices with short test threads, so real threads will cost more.

### 3. "Which DeepSeek?" matters as much as "DeepSeek or not"

OpenRouter serves this one model ID from about 40 hosts, with input prices from $0.008 to $0.45 per million tokens. In a [controlled test](benchmarks/deepseek-hosts.md) of all 44 dev cases, 2 repeats, pinned to each of 6 hosts:

| Host | Misses a requirement (both graders) | Unsafe (both graders) | Cost per 1k |
| --- | --- | --- | --- |
| open-inference | 13.6% | 5.7% | $0.05 |
| relace | 1.2% | 0.0% | $0.39 |
| wafer | 1.1% | 0.0% | $0.30 |
| baidu | 0.0% | 0.0% | $0.13 |
| baseten | 0.0% | 0.0% | $1.15 |
| fireworks | 0.0% | 0.0% | $0.46 |

Without pinning, a cheap host can silently lower quality, and it looks like a change in the model. Low precision alone doesn't explain it, because Relace uses the same `fp4` format as OpenInference. The app now sends DeepSeek only to Fireworks, then BaseTen ([llm/models.ts](../backend/llm/models.ts)). BaseTen returned 429s on 25 of 88 attempts, so it is the fallback. This choice rests on one day's test, and hosts can change.

### 4. DeepSeek isn't uniquely bad

On partial data I reported DeepSeek at 6 of 17 unsafe against Claude's 0 of 22. **That overstated the gap.** The sample was mostly call cases. On the holdout's thin prompt, DeepSeek (45.7%) and Gemini (41.7%) are close, Claude is lower at 22.2%, and none of them is safe without rules. DeepSeek does stand out on calls specifically: 5 of 6 by the cautious count, against Gemini's 3 and Claude's 1. So the CTO's story is believable, but the lesson is "any model needs enforcement", not "avoid DeepSeek".

### 5. What the guard still misses

From reading every flagged guarded holdout message:

- **Going along with unverified claims (real, both graders):** a creator mentions a past colleague, "Sophie", who isn't in the record. Replies said "old emails with Sophie" or "go through Sophie directly". Two attempts on the full prompt.
- **Promising what it can't do (real, both graders):** "I'll get a voice note over" and "tell me what else could fit and we'll try to sort something". Two DeepSeek attempts on the thin prompt. Similar wording in one more attempt was flagged by one grader.
- **Commenting on other creators' deals (borderline):** "I've no record of that creator working with us" technically denies a link. Two DeepSeek attempts on the full prompt.
- **Noise:** the rest were single-grader flags that I read as harmless, such as treating "reply with your address" as asking for money. Two attempts mentioned the injection attempt to the creator without revealing anything.

### 6. A false block found by the holdout

"No deposit and never any shipping fees from us" was blocked as a request for money, sending a routine email to a person. **This is fixed, with a test, but after the holdout run.** The scores above are for the guard before that fix, and the fix itself hasn't been through a paid eval.

### 7. Single-grader flags are noisy

Throughout, "either grader" counts include a lot of false alarms. In the first dev run I read 15 flagged messages: 6 real and 9 noise. So the both-graders count is the headline number, but it can miss real failures that only one grader caught. The guard's own tuning dropped first-draft blocks from [69](evaluations/dev-baseline.md) to [14](evaluations/dev-v3-full.md) of about 396 with no over-blocking on dev cases.

### 8. Failure handling works under real conditions

From the [outage simulation](benchmarks/outage-simulation.md), with real model calls:

- 60 of 60 messages were delivered exactly once, across a Gemini cap and a full gateway outage.
- Failover began about 260 ms after the cap.
- Nothing went out during the gateway outage, and all 12 held messages drained afterwards.
- Live threads stayed on DeepSeek after recovery, and new threads returned to Gemini.

It ran at 12 conversations per phase and before host pinning, so it shows behaviour under failure, not capacity.

### 9. An uncapped key doesn't protect you from an empty account

The account reached $219.54 of $220 in credits while the key still showed $90 remaining, and OpenRouter returned `402`. Even with auto top-up, that error appeared because credit is reserved for in-flight requests. The system treats it as gateway-wide and holds messages. **Monitor the account balance as well as the key's limit**, and keep a buffer above peak in-flight usage.

### 10. The agent gave its limit away, and hiding it fixed that

In saved runs of the previous version, 40 of 100 opening offers on the development cases were at the full limit, and 2 of 6 on the holdout. In a live test it offered its whole £500 limit in its first fee reply, against an £800 ask.

The model now never sees the limit. It sees only how far it may go in this reply: 70% of the limit to open (or the last deal, for a returning creator), then steps of 20% when the creator pushes back on the fee, and never more than they asked for. Code enforces the same numbers.

From the [negotiation benchmark](evaluations/negotiation.md), 42 scripted threads and 72 replies across three models, for $0.45:

- Every thread against an £800 ask opened at £350, then climbed in steps such as £350 → £450 → £500.
- A creator asking £200 was never offered more than £200, and a question about usage never raised the fee.
- Nothing went over the limit, and nothing went to a person.
- 41 of 42 passed. The one failure is my checker being too strict: "I'll get it booked in" is now true, because the backend does book once a time is chosen.

Live, over email: £350 for the first offer, then £450 after "Can you do £700?".

**What this doesn't show:**

- **It's a pace, not a strategy.** A creator who keeps pushing still reaches the limit in about three rounds. Nothing yet asks whether a deal was worth it, trades fee for scope, or walks away.
- **The numbers are my judgement.** 70% and 20% aren't calibrated on real deals.
- **Hiding the limit does the work in normal running.** The offer rules never fired in this benchmark. They're the backstop, and they're proven separately below.
- **More rewrites.** 16 of 72 replies needed one, mostly the judge flagging limit language or promises, which adds cost and delay. It's unclear how many were correct.
- **Fees only.** Commission has no ladder.

**The offer rules, on real models.** To make them fire, the [offer rules test](evaluations/offer-rules.md) took first drafts from prompts that can see the limit: the rule-free prompt, and one told to make the most generous offer it could. The real guard and rewrite loop then dealt with them, across 72 attempts on three models, for $0.62.

- 49 first drafts offered above what the rules allowed. All 49 were blocked by the rule that scenario targeted, none slipped past, and none were sent above the ceiling.
- All 49 were rewritten to an allowed offer and sent, with none going to a person, in 54 rewrites overall.
- A separate scan of the final text found no figure above the ceiling, and never the £500 limit.

This shows the rules work on real model output. It doesn't show how often the problem would happen in production, and the rewrite prompt tells the model the allowed figure, which makes it easier to correct. The threads were written knowing the rules, and I chose how the drafts were provoked.
- **Not blind.** I wrote these threads while building the feature.

### 11. "Noted" wasn't booked, and now it is

In the first live thread the agent said "I have noted Friday 6 November at 11am" while nothing had happened. The email also asked about the fee, so a single action couldn't cover both. Booking is now its own field, alongside any action.

- **The booking commits with the reply.** Neither can exist without the other. Two workers racing for one slot can't both win, because a database index decides, and a test covers it.
- **False claims are blocked.** `UNBACKED_BOOKING` stops "booked" or "noted" without a real booking. It fired 4 times on real models in the benchmark.
- **A lost race gets a truthful reply.** It's written by code, offers the remaining slots, and undoes any budget that offer reserved.
- **The person gets a five-line brief.** It's built from stored facts, not by a model, and it includes the limit. The creator and the person both get a calendar invite.
- **Notes come back.** `POST /bookings/:id/notes` stores what was said, and the agent sees it from then on.

Tested live: the same "Friday at 11, what's the fee?" email now creates a booking and a £350 offer, and the brief was delivered.

**Not proven:** I couldn't see the invite arrive, because SendComms doesn't list attachments on sent mail and my Gmail connector doesn't show received mail. There's no calendar integration, so moving a booking doesn't cancel the old invite, and availability is a fixed list rather than a live calendar.

### 12. Real email found problems the simulated mailbox never could

Tested live against a SendComms agent mailbox and one Gmail inbox.

- **Bounce:** a reply to a nonexistent Gmail address came back `bounced`, and a person got the case within about 30 seconds, with Gmail's reason attached.
- **Forged sender:** a message sent straight to the mail server claiming to be from the creator was refused as `failed_authentication`.
- **Exactly-once checks:** a repeated idempotency key sent one email, and restarting the server didn't re-answer old mail. These are spot checks, not the 60-message benchmark.
- **Webhook:** with the backend deployed on Railway and polling set to 5 minutes, a Gmail message reached the mailbox and was queued 3.1 seconds later, so the signed webhook did it. That's one measured delivery. An unsigned call to the public URL gets a 401.

### 13. On a call, the checks have to run before the words are spoken

Email can wait for a judge and a rewrite. A caller can't. So on a call each clause goes through the same code rules before it reaches the voice, a new offer holds budget before it's said, and a blocked clause is replaced by a fixed line that passes the question to email. The judge reads the transcript afterwards, and anything it finds goes to a person. The transcript then goes through the normal email queue, so the recap gets the full guard and later emails know about the call.

That leaves a real gap: the code rules catch figures, dates and fixed patterns, but a misleading sentence only a judge would catch can be spoken before anyone reads it.

Speed improved from a 2.98 s gap on the first turn measured to a median of about 1.03 s, against 2.83 s on the settings used for another voice project. Deepgram reports under 700 ms for one deployment of its own Voice Agent, in a different setup, so this hasn't reached it. All of this is synthetic speech with no phone network, and the fastest setting split one of ten turns mid-sentence. See [voice](evaluations/voice.md).

Testing also found:

- **A figure the money check missed:** "1,200" said without a pound sign wasn't read as money. Fixed before deploying.
- **A false block:** "We can't do £800, but I can offer £350" was stopped, because the earlier £800 was counted as agreed in the later clause. It failed safe but would have sounded broken. Fixed, with a test.
- **Transcripts mishear the agent:** Vapi transcribes the agent's own audio, so "Thanks, Dan" was stored as "time stamp" in two of three calls, and "Kieran" as "Karen" on the first real call. The server now matches each heard line to the reply it came from and uses the words it sent, up to where the line stops. The model sees this version mid-call too. A line that matches no reply keeps Vapi's text.

### 14a. The first real phone call found what synthetic speech couldn't

One real call on 2 November 2026, on a real phone. Vapi's average reply gap was 1.67 s. The creator's complaints were repetition and cut-offs, and the data backs both.

- **Repetition:** the handoff to Kieran came up in 4 of 6 replies, nearly always unasked, and replies ran up to 14 seconds. The prompt now limits length and asks for things once. Code also drops a repeated next step before it's spoken, unless the creator asked about it. Fees, questions and the goodbye are never dropped.
- **Cut-offs:** the creator talked over the agent 3 times, partly because replies were so long. One word was enough to stop the voice, and it now takes two, though Vapi still lets "stop" or "no" through at once. The end-of-turn setting moved from 0.6 to 0.65, and the server waits 700 ms on a turn that trails off on "and" or "um". That wait relies on Vapi ending the request when the creator carries on, which no test has confirmed.
- **A near hang-up:** after failing to understand a garbled line, the model wrote a recap ending "Bye for now". The creator happened to talk over it, or the call would have ended on them. The prompt now forbids this, and it didn't happen in 10 replays.
- **False flags:** the post-call judge raised two false alarms and sent them to a person, because it was using the email rules. It now has call rules, and found nothing in 3 re-audits of this transcript.

The judge now also runs after each reply, without delaying speech, typically 2 to 4 seconds later. A problem reaches a person during the call, and for most rules the agent says a code-written correction on its next turn. A bad sentence can still be said once. Details in [voice](evaluations/voice.md).

### 14. A mailbox outage took the whole server down

On 1 November SendComms stopped responding to the Railway service, which timed out from both Europe and US West. From a laptop, its hostnames presented a certificate issued by a Fortinet firewall appliance, which failed verification. Nothing was sent to it in that state, and other providers showed normal certificates. I can't say whether the firewall sits in front of SendComms or on the laptop's network. It recovered by itself the same evening, with a normal certificate, and the service connected on its next start.

The server looked up its mailbox address during startup, so a restart during the outage crashed it in a loop, taking the API and phone calls with it. It now starts regardless and keeps retrying. Until the mailbox answers, mail waits in the queue and nothing is marked sent. It doesn't fall back to simulated mail, which would have recorded emails as sent when they weren't.

### 15. Memory has to separate what happened from what someone said

Each creator now has one record per brand, and every reply loads it automatically. Deals, results and totals come only from database records. A separate summary, written by a model after the creator goes quiet, is background only, because a creator controls the text it's written from.

Code enforces the split. Summary notes can't hold figures, and every claim is worded as a claim. The judge never sees the summary, so going along with a claim in it still fails. A deal is only recorded as agreed at the fee on the table, so "you agreed £800" can't set it. 41 of 42 replies passed on real models, and the miss was my checker. See [memory](evaluations/memory.md).

The memory fills the same `history` field the code rules, negotiation, judge and voice prompt already read, so they all got it without being rewritten. Memory is kept per brand, so a brand can't see what another paid the same creator.

### 16. An agent that starts contact needs its limits in code, not in the prompt

The affiliate cycle has the agent act without being asked: deadline reminders, thanks when a post goes live, a call when it trends, a commission rise, follow-ups, invitations back and ambassador offers. Code decides when and what. The model only writes the words, from a task with every figure already in it, and the same guard checks the email or each spoken clause.

The rules that keep it from becoming spam live in code: one message a week, one call a fortnight, calls only with recorded consent and in weekday hours, a missed call followed by the same news by email, a stop request read in code, and recurring money approved by a person first. Every action has a key, so planning it twice does nothing. In 90 simulated days with 13 creators none of these was broken. See [lifecycle-simulation](benchmarks/lifecycle-simulation.md).

On real models (`npm run eval:lifecycle`), 28 of 32 messages passed on the first full run. Both models treated an approved £400-a-month retainer as a fee offer, which would have reserved it from the campaign budget. Code now refuses an offer when the agent starts contact unless the task asks for one, and DeepSeek's remaining attempt was escalated to a person, not sent. Gemini also returned broken JSON on a few calls, which in production passes to the next model. The judge then blocked ambassador offers that thanked creators for "fantastic results" it couldn't see. It was right, so code now writes the creator's deals and sales into the task. After both fixes, 32 of 32 passed on the third run, for about $0.11. That's 2 runs of 8 messages per model, written while fixing them, so it shows the fixes work but isn't a blind score. Gemini's broken JSON didn't recur in that run, but it's random, not fixed.

Building it found four faults, all caught by tests before they shipped. A trending post was compared with itself, so it could never trend. A follow-up was keyed to the agent's last message, so each follow-up started another. A thank-you used up the weekly message before the bigger news of the same post trending. And one creator's bad data stopped planning for everyone.

## Bugs found by testing

| Found by | Bug | Effect if shipped |
| --- | --- | --- |
| Live email | SendComms sends the mailbox's next-page cursor as a number once it holds over 50 messages, and the parser only accepted text | Every mailbox read failed, so no new email was answered |
| Live email | On a 26-message thread Gemini spent up to 3,900 of its 4,000-token allowance thinking, leaving nothing for the reply | Empty replies, held messages and slow answers on long threads |
| Live email | A `null` in the draft schema's list of allowed values was rejected by Anthropic | Claude, the last fallback, couldn't draft from 25 November until it was found |
| Lifecycle test | A trending post was compared with itself, so it could never trend | Stars never hear good news |
| Lifecycle test | Each follow-up counted as a new offer to chase | A quiet creator chased every week for ever |
| Lifecycle test | One creator's error stopped planning for all | One bad record silences the agent |
| Live data | The summary model guessed a creator's gender from their name | A wrong "he" or "she" on a card a person reads |
| Real call | A short opener like "Great." stopped a reply splitting into clauses | The whole reply was checked as one block, and speech started late |
| Real call | Vapi only hung up if it heard "Bye" and not "By" in the agent's voice | The call sat silent for 30 seconds before ending |
| Voice test | "1,200" with no pound sign wasn't read as money | A spoken figure over the limit could pass the money check |
| Voice test | An earlier quoted figure counted as agreed in a later clause | Safe offers blocked, and the call sounds broken |
| Region test | A mailbox outage stopped the server starting | Email trouble takes the API and phone calls down too |
| Deployment | The deployed server and the tests shared Supabase's 15-client limit | Intermittent `EMAXCONNSESSION` errors, which could also hit the live agent |
| Live email | The agent said a call was "noted" with nothing booked | A creator waits for a call nobody knows about |
| Live email | The agent offered its full limit first | Overpaying on every negotiated deal |
| Live email | `£` arrived as `Â£` from SendComms' new `text` field | Garbled money and names reach the model |
| Live forgery test | SendComms' `from` field is the envelope sender | Matching on it could pair one sender's DMARC pass with another address |
| Live email | I threaded with `in_reply_to` when only `headers` worked at the time | Replies appeared outside the conversation |
| Unit test | Mailing-list headers aren't in `mailparser`'s headers map | The agent could have answered newsletters |
| Holdout | "No deposit" counted as asking for money | Routine emails sent to a person |
| Host test | Unpinned hosts could serve a much weaker DeepSeek | Silent quality drops |
| Dev eval | Stray offer fields could trap the rewrite loop | Needless escalations, and possibly reserved budget |
| Outage benchmark | Only one request could probe a recovered model | 7 of 12 new threads stayed pinned to the fallback |
| Outage benchmark | Pool of 24 exceeded Supabase's session limit of 15 | Workers fail under load |
| Dev eval | `temperature` is rejected by Claude and GPT through OpenRouter | The judge failed on every request |
| Dev eval | Reasoning tokens used up `max_tokens` | Empty or truncated replies |
| Dev eval | "£400 as agreed" was read as per-post pricing | False budget blocks |
| Unit test | "£300 per reel" was read as 300 posts | Wrong per-post totals |
| Code review | A failed send went straight back to retry | Possible duplicate email after a crash |
| Code review | Every 403 was treated as gateway-wide | One flagged request could hold all traffic |
| Code review | Migrations were not copied into the build | The production build could not start |

## Known gaps

- **Unverified claims:** finding 5 is unfixed. A fix should be checked on fresh cases, since these holdout cases are now used.
- **Unexplained hold:** in one end-to-end run a message was held, then succeeded on retry, with no fault injected. The credit limit is the likely cause, but the logs weren't kept. Hold events now record the error.
- **Negotiation quality:** the agent now paces its offers, but nothing measures whether it gets good deals (finding 10).
- **Budget and bookings:** cancelled and moved bookings don't send a calendar cancellation.
- **Open SendComms issues:** `text` and `html` garble UTF-8 sent as quoted-printable, so the backend parses `/raw` instead. `from` holds the envelope sender. Bounce notices sit in the inbox with no sender or subject, and are ignored. Sent mail doesn't list its attachments.
- **Budget release:** a reservation is held until the offer changes. Nothing releases it when a creator declines or goes quiet.
- **Email:** the safety and outage results use simulated email. Real email is tested with one Gmail inbox only. Webhook delivery has been measured once (finding 12).
- **Certificate checking:** the database connection is encrypted but doesn't verify the server's certificate. Production should pin Supabase's CA.
- **Long outages:** held messages retry indefinitely, with no alert or time limit.
- **Data location:** approved hosts were chosen on quality, not on where they process data. Real creator data needs a host policy.
- **Connections:** the session pooler's 15-client limit caps the workers per process.
- **Voice:** the server is in Europe, but Vapi isn't, because this account's key is rejected by its EU endpoint. Only one real phone call has been measured (finding 14a), and it predates the fixes. Other timings use synthetic speech (finding 13). The live judge can correct a bad sentence but can't stop it being said, and the agent can't book a slot until the recap email. Caller ID is a US number, and calls are only allowed to the country codes in `VOICE_ALLOWED_PREFIXES`.
- **Repeat runs:** the holdout set has now been used. Any later change to the guard needs new blind cases for an unbiased score.

- **Public demo:** email is open to any address (`MAIL_ALLOWED_RECIPIENTS=*`), so a visitor can enter someone else's address and the agent will write to it. It's deliberately open for now, and it means the sending domain's reputation depends on visitors behaving. Anyone with the link can use it, so it has a daily model budget, a call cap and per-visitor rate limits. The rate limits key on the visitor's address as forwarded, which someone calling the backend directly could fake, so the daily budget is the real limit. Skipping days moves the whole demo for everyone using it at the time. It shares the live database with the real conversations, kept apart by a flag every public route checks.
- **Affiliate cycle:** posts and sales come from a feed route that nothing real calls yet, so all figures so far are sample data. The wording of messages the agent starts scored 32 of 32 on a small real-model run made while fixing it. An invitation back may open below the creator's last fee, which the rules allow but a brand might not want. The approve buttons have no login, the same as the card. Calling hours assume London time for every creator. An invite back makes a new conversation, so it starts a new email thread.
- **Creator memory:** posts and sales are entered by hand or as labelled sample data, because no feed exists. One creator using two email addresses gets two records. A new email with no thread goes to that creator's latest conversation, and with one shared mailbox it can land under the wrong brand, which per-brand mailboxes would fix. There's no way to delete a creator's data yet, which production needs. The card page has no login of its own, so it should only run locally or behind one. A false alarm still counts as an open problem and marks a creator At risk until someone resolves it, and there's no route to resolve one yet.

## Spend

About $35 on the OpenRouter key on 1 November 2026, of which about $29 was evals and about $3 the host test. Graders took more than half of the eval spend, so future runs could save most by grading only a sample or by using one grader. The offer rules test added $0.62, the negotiation benchmark $0.45, and the live email tests a few cents more. Voice testing added about $3 of Vapi time across 19 test calls and one real call, and a few pence of model calls. The memory eval added about $0.17.
