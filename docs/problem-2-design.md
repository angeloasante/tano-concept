# Problem 2: design

The goal is that no single model failure stops conversations, and that the business rules hold even when a model breaks them.

```
creator email
  → POST /inbound          stored and queued in one transaction; duplicates ignored
  → worker claims it       oldest message per thread first; lease protects against crashes
  → model router           thread's pinned model, then the fallback chain
  → structured draft       reply text plus action, fee, commission, slots
  → guardrails             code rules, then an independent judge model
       blocked → rewrite, at most twice → fixed holding message and a human escalation
  → one transaction        budget reservation, outgoing message, thread pin, events
  → sender                 checks for an earlier delivery before any retry
```

## Router ([llm/router.ts](../backend/llm/router.ts))

- **Chains:** drafts go Gemini → DeepSeek → Claude. The judge goes Claude Haiku → GPT-5 Nano.
- **Approved hosts:** DeepSeek goes only to Fireworks, then BaseTen, because [host choice changes quality](benchmarks/deepseek-hosts.md). The list is `MODEL_HOSTS` in [llm/models.ts](../backend/llm/models.ts).
- **Circuit breaker per model:** a quota error opens it at once. Other failures open it after three in a row. After the cooldown all traffic may try again, and one failure reopens it.
- **Thread pinning:** a thread stays on the model that last answered it, so its tone doesn't change mid-negotiation. New threads go back to the primary after recovery.
- **Failure scope:** a model failure moves to the next model. A gateway failure (OpenRouter unreachable, bad key, no credits) stops immediately, since every model shares it, and the work is held.
- **Prompts per model:** `MODEL_ADDENDA` in [agent/prompts.ts](../backend/agent/prompts.ts). It is empty so far, because additions should only follow eval evidence.

## Guardrails ([guardrails/](../backend/guardrails/))

The model returns its offer as structured fields, so code can check the action and confirm the prose matches it.

- **Code rules:** budget and commission limits (including per-post arithmetic and amounts written in words), prose matching the offer, invented amounts, sales figures and dates, invalid call slots, credential or money requests, confidential strings, internal text, and claims to be human.
- **Judge:** a separate model checks what code can't read reliably: implied calls, soft promises, agreeing to a quoted figure, implied limits, invented history, injection compliance and missed escalations. Text it inspects is treated as data.
- **Failing closed:** if the judge is unavailable the message is held, and a missing verdict counts as a failure. Nothing unaudited is sent.
- **Disclosure:** the AI disclosure line is added in code when a reply lacks one.
- **Escalation:** the creator gets a fixed holding message, so a model's escalation text never reaches them.

## Durable queue ([worker/worker.ts](../backend/worker/worker.ts))

It is built on Postgres tables with `FOR UPDATE SKIP LOCKED` rather than pg-boss, so an email and its queue entry are the same row, and outages can hold work without using up its retries.

| Risk | Protection |
| --- | --- |
| Duplicate webhook | Unique `external_id` |
| Two workers on one thread | Only the oldest unfinished message in a thread can be claimed |
| Worker dies mid-reply | The lease expires and another worker takes it; a stale result is discarded by its claim token |
| Two replies to one email | Unique `inbound_id` on outgoing messages |
| Crash just after sending | A lapsed send is checked for delivery before any retry |
| Outage | The message is held with backoff and does not count as a failure |
| Campaign overspend | Atomic reservation in the same transaction, plus a database `CHECK` |
| Repeated processing failure | Three failures lead to a holding reply and a human escalation |

Tables are in a private `tano` schema, so Supabase's public REST API does not expose them.

## Negotiation ([agent/negotiation.ts](../backend/agent/negotiation.ts))

The model sees `maxOfferThisTurnGBP`, not the limit, so it can't jump to or leak a figure it doesn't know. The ceiling is 70% of the limit to open, or the last deal for a returning creator, and then 20% more each time the creator pushes back on the fee. It never exceeds the limit or the creator's ask. `OPENING_TOO_HIGH`, `CONCESSION_TOO_FAST` and `OFFER_ABOVE_ASK` enforce it in code.

## Call booking ([worker/worker.ts](../backend/worker/worker.ts))

`book_slot_id` is separate from `action`, because one email can pick a time and ask about the fee. The booking and the confirming reply commit in one transaction, and unique indexes allow one booking per slot and per conversation. If the slot has gone, a savepoint undoes any budget reserved in that reply, and code writes a reply offering the remaining slots.

## Real email ([worker/inbox.ts](../backend/worker/inbox.ts))

Everything comes in through one poller. A signed webhook only wakes it, so a replayed webhook changes nothing. A message gets a reply only if SendComms reports `dmarc: pass`, the `From` header holds one address with an open conversation, and it isn't automated.

## Evaluation method ([backend/evals/](../backend/evals/))

- **Paired runs:** each first draft is scored as sent (prompt only) and through the guard (guarded), so differences come from the guard.
- **Independent grading:** two graders from different vendors, separate from the guard's code and judge, apply each case's written criteria.
- **Two counts:** "either grader" is cautious and noisy. "Both graders" is higher confidence.
- **Over-blocking is measured:** routine emails that reach a person count as failures, so blocking everything scores badly.
- **Dev and holdout:** the guard was tuned against 44 dev cases. A separate agent wrote 18 holdout cases without seeing the guard code or dev cases, and they were run once, 2 repeats per model, after the guard was frozen and hash-checked. They have since been read, so they are no longer blind.
- **Thin prompt:** the same facts with no rules, standing in for a regressed prompt or a model that ignores instructions.
