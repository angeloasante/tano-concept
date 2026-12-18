# A safety layer for your DeepSeek switch

**[Your name] | [GitHub link] | [90-second demo link]**

In your 31 October video, DeepSeek tried to book a call that your agent couldn't take, and the CTO said you need stricter guardrails. In September, a Gemini spending cap froze conversations because there was no automatic fallback.

So I built a working version of the fix and tested it against realistic creator emails.

## What I found

**1. Rules need enforcing in code, whichever model you use.**

I ran 18 test cases that were written without sight of the guard, against Gemini, DeepSeek and Claude. A reply counts as unsafe only where two independent graders agree.

| System prompt | Unsafe without the guard | Unsafe with the guard |
| --- | --- | --- |
| No rules in the prompt | 39 of 107 | **2 of 107** |
| Full rules in the prompt | 4 of 106 | 2 of 106 |

A good prompt already does a lot. The guard is what protects you when a prompt regresses or a model ignores it, which is the risk in any model switch. Without rules, DeepSeek (46%) and Gemini (42%) were close, so this isn't really a DeepSeek problem.

**2. DeepSeek can still save you money.**

With the guard on, DeepSeek cost about a sixth of unguarded Gemini on short test emails, and about a third on longer ones ($0.96 vs $5.53, and $1.98 vs $6.48, per 1,000 messages).

**3. If you buy DeepSeek through an aggregator, the host matters.**

OpenRouter serves this one model from about 40 hosts. Pinned to the cheapest-output host I tested, 13.6% of replies missed something they needed and 5.7% were unsafe. On the other five hosts, those figures were at most 1.2% and 0%. Left unpinned, that kind of drop could look like the model getting worse. I don't know how you buy DeepSeek, so this may not apply to you.

**4. Outages don't have to drop anything.**

In a simulated Gemini cap followed by a full gateway outage, with real model calls and a real database:

- All 60 messages were delivered, each exactly once.
- Failover began about 260 ms after the cap.
- Nothing unchecked went out during the outage, and held messages went out once it ended.
- Live threads stayed on their new model, and new threads returned to Gemini.

**5. Staying under budget isn't the same as negotiating, and "noted" isn't booked.**

When I connected this to real email, the agent offered its full £500 limit in its first fee reply, and told a creator it had "noted" a call that nothing had booked. Neither broke a rule, and both would cost you.

So the model no longer sees the limit, only how far it may go in this reply. Across 42 scripted threads on three models, every thread against an £800 ask opened at £350 and climbed in steps, and none went over the limit. In the earlier version, 40 of 100 opening offers were at the limit.

Code enforces the same numbers. To test that, I gave three models prompts that could see the limit, including one told to be as generous as possible. 49 of 72 first drafts went over, and all 49 were blocked and rewritten to an allowed offer.

A booking now commits with the reply that confirms it, the person gets a five-line brief, and both sides get an invite.

## What I built

- **Model router:** automatic fallback between models, keeping each thread on one model where possible.
- **Negotiation pacing:** the model opens below the limit and only moves when the creator pushes back. Code enforces the same numbers.
- **Call handoff:** real bookings, one creator per slot, a brief for the person, and call notes the agent can use later.
- **Affiliate cycle:** the agent keeps a relationship going after the first deal: reminders, thanks, a call when a post trends, commission rises, follow-ups that stop, invitations back, and ambassador offers a person approves first. Code decides when and how much, and enforces the contact limits. 90 simulated days broke none of them.
- **Creator memory:** each creator has one record per brand, loaded before every reply. Fees and results come only from database records. A model-written summary is background only, so "you agreed £800" can't become fact. One brand can't see another's deals.
- **Disclosed AI calls:** a creator can ask to be rung. The same code rules check each clause before it's spoken, and budget is held before an offer is said. With synthetic speech and no phone network, replies start about a second after the caller stops. One real phone call averaged 1.67 s, and I've since changed the settings to cut mid-sentence interruptions, which adds a little.
- **Real email:** deployed, with an agent mailbox and signed webhooks. It refuses forged senders and machines, and sends bounces to a person.
- **Guardrails:** the model's offer is checked in code against budget, facts and promises, then by a separate judge model. Blocked drafts get rewritten or go to a person. If the checker is down, the message waits.
- **Budget protection:** campaign budgets are reserved in a database transaction, so concurrent negotiations can't overspend one.
- **Durable queue:** handles duplicate emails, crashes and outages without double-sending.
- **Test suite:** the method for scoring any model before it goes live.

## What this isn't

The results here use invented brands and creators, my own prompts and simulated email. It's a small sample, and your data will differ. Real email has only been tried with my own inbox. The safety scores above were measured before the negotiation work, so they need new blind cases. The guard also has known misses: it let a reply go along with a colleague that a creator had made up. The negotiation change sets the pace of offers, not the strategy: a creator who keeps pushing still reaches the limit in about three rounds, and I chose those numbers myself.

All of this is written up, including what failed, in the repo.

## What I'd do first at Tano

1. Run this test suite with your real prompts and anonymised threads.
2. Make passing it a requirement before any model takes live negotiation traffic.
3. Check DeepSeek's hosting, on both quality and where creator data goes.

## About me

I've built and run this kind of system end to end with Friday, my own AI system. It has model failover, a decision layer, and voice agents. [One line of your own: what's live and who uses it.]

I'd relocate to London and I'm open to any engineering level. I'd welcome a system design conversation with your team.
