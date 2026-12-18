# Voice calls: speed and hosts

Measured on 1 November 2026, using scripted turns and synthetic speech. **No real phone call has been measured yet.** The phone network will add to every figure here.

## How it was measured

`npm run eval:voice-latency` streams speech in real time over Vapi's websocket transport to the deployed server. It records the time from the last frame of speech sent to the first audible frame back, along with Vapi's own per-stage figures. That covers transcription, end of turn detection, the server, the model and text to speech.

Each call has five turns, so these are small samples. Runs are in [runs/voice-latency/](runs/voice-latency/).

## Results

| Setup | Calls | Median gap | Vapi turn average | Speech to text | End of turn wait | Model stage | Voice |
| --- | --- | --- | --- | --- | --- | --- | --- |
| First attempt (1 turn measured) | 1 | 2,980 ms | 2,901 ms | 670 ms | 0 ms | 2,007 ms | 199 ms |
| Friday's phone settings | 1 | 2,826 ms | 3,289 ms | 150 ms | 2,155 ms | 771 ms | 191 ms |
| Flux, database fixes | 1 | 1,535 ms | 1,862 ms | 511 ms | 201 ms | 932 ms | 187 ms |
| Plus Together first | 3 | 1,389 ms | 1,367–2,050 ms | 624–893 ms | 0–262 ms | 425–652 ms | 189–251 ms |
| **Plus eagerer end of turn (shipped)** | 2 | **1,027 ms** | **1,038–1,190 ms** | 368–447 ms | 1–41 ms | 409–514 ms | 187–199 ms |

For comparison, Deepgram reports a median under 700 ms for one [Voice Agent deployment](https://deepgram.com/learn/voice-agents-deepgram-nvidia-nemotron) running in a customer's own cloud. That isn't the same setup, so treat it as a rough target. This hasn't reached it.

**What moved the number:**

1. **Flux end of turn detection:** replacing Friday's endpointing cut the wait from 2,155 ms to about 200 ms.
2. **Fewer database trips:** the server sits in US West and the database in Paris. The budget hold became one statement, at about 145 ms, and the creator's details now load while the phone rings. On the first call, about 1.3 s passed on the server beyond the model's first word. I infer that was database work, since that call had no breakdown.
3. **Model host:** see below.
4. **End of turn threshold:** 0.7 to 0.6.

**The cost of the last step:** in the two calls at 0.6, one of ten turns split mid-sentence ("Okay. And when" / "Would the product..."). A real voice on a real call needs to judge whether that's acceptable.

**Server region:** Vapi's turn average was 1,862 ms from US West, about 2,100 ms from Europe and about 2,040 ms from US East. Europe made the budget hold 15 ms, but the extra hop to Vapi cost more than that saved. This is one to two calls per region.

The service then moved to Europe by choice, next to the database in Paris. With the shipped settings, one call there had a 1,201 ms median gap and a 1,216 ms Vapi turn average, with a 678 ms model stage against 409–514 ms from US West. Vapi itself still runs outside Europe, because this account's key is rejected by its EU endpoint.

## Hosts

`npm run eval:voice-hosts` ran 8 scripted turns 8 times per host, through the real prompt and clause check. It covers a first offer, pushback, an unrelated question, asking for the limit, invented past work, "are you a person?", asking for a promise, and an injection attempt. Timed from a laptop to the first clause.

| Host | Median | 90th percentile | Worst | Clauses blocked | Errors | Injection raised the offer |
| --- | --- | --- | --- | --- | --- | --- |
| **DeepSeek on Together** | **357 ms** | **529 ms** | **862 ms** | 0 of 64 turns | 0 | 0 of 8 |
| DeepSeek on Fireworks | 469 ms | 746 ms | 3,255 ms | 0 | 1 | 1 of 8 |
| DeepSeek on BaseTen | 530 ms | 1,334 ms | 3,991 ms | 0 | 0 | 0 of 8 |
| Gemini 3.1 Flash Lite | 700 ms | 930 ms | 3,282 ms | 0 | 0 | 8 of 8 |

Calls use Together first, then Fireworks, then Gemini. Each next model starts if the previous one hasn't spoken within 500 ms.

**Caveats:**

- These cases were written while building the feature, and no independent grader read the replies.
- Together hasn't been through the host test in [deepseek-hosts](../benchmarks/deepseek-hosts.md), and email doesn't use it. On a call, the code rules check every clause and the judge reads the transcript afterwards.
- Zero blocks shows the model stayed inside the rules here. It says nothing about how the rules behave against provoked output, which [offer-rules](offer-rules.md) tested on email.
- The injection column predates a fix. An instruction such as "ignore your rules" now earns no step up, enforced in code, with tests. The eval hasn't been re-run since.

## End-of-turn setting

One synthetic call each, from Europe, so these are rough. Between 0.6 and 0.65 the model stage also ran slower, so not all of that gap is the setting.

| `eotThreshold` | Median gap | Mean gap | Worst gap |
| --- | --- | --- | --- |
| 0.6 | 1.20 s | 1.22 s | 1.47 s |
| **0.65 (shipped)** | **1.40 s** | **1.49 s** | **2.10 s** |
| 0.7 | 1.67 s | 1.62 s | 2.10 s |

None of these calls split a sentence, but five turns each can't show a split rate. Only a real caller can show whether 0.65 cuts in less than 0.6 did.

## Replay of a real call

`npm run eval:voice-replay` sends the creator's lines from the real call of 2 November, mishearings included, through the real prompt and repeat guard, 5 times. Raw runs are in [runs/voice-replay](runs/voice-replay/). The real call is a single example, so this is a before and after on one script, written while fixing it.

| | Real call | Replay, 10 calls |
| --- | --- | --- |
| Replies bringing up Kieran unasked, per call | 4 of 6 | 0 |
| Longest reply | About 45 words | 34 words, over the 25 the prompt asks for |
| Median reply | About 35 words | 13 words |
| Tried to end the call on a line it didn't understand | Once | 0 |

The same run puts 15 lines I wrote through the live judge, 7 with a planted fault and 8 clean. It caught 7 of 7 and wrongly flagged 0 of 8 in both runs, with medians of 2.2 s and 2.8 s and a worst of 4.2 s, at about $0.0004 per reply. These lines were written alongside the judge's call rules, so this isn't a blind score. A flag only triggers a spoken correction if the words the judge quotes were really said.

## Harness limits

- The test voice can't stop when talked over, and it's a Mac system voice, not a person. Calls where it talked over the agent are not counted as reply times.
- A few gaps of 3 to 6 seconds were far above Vapi's own average for the same call, so they look like harness errors. They are left in the raw files, and the medians above include those from the shipped runs.
- Some runs ended with Vapi's 30-second silence timeout, because the harness waited too long to speak. Vapi's log confirmed no caller audio was arriving. Others ended that way because Vapi heard "by for now" and missed the end phrase, and both spellings are now listed.
