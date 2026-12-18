# Evaluations

| Report | Cases | What it is | Use it for |
| --- | --- | --- | --- |
| [holdout-thin.md](holdout-thin.md) | Holdout | Frozen guard, rule-free prompt | **The unbiased score** |
| [holdout-full.md](holdout-full.md) | Holdout | Frozen guard, production prompt | **The unbiased score** |
| [negotiation.md](negotiation.md) | Scripted threads | Bargaining and booking, checked by code. Written while building the feature, so not blind | How offers move |
| [offer-rules.md](offer-rules.md) | Scripted threads, provoked drafts | Do the offer rules work on real model output? Not a measure of how often the problem happens | Proof of the backstop |
| [voice.md](voice.md) | Scripted turns, synthetic speech, one real call | Call speed by setting, region and host, and a replay of the real call | How fast a call is, and why |
| `runs/lifecycle/` | 8 kinds of message the agent starts, 2 models | Do messages the agent starts state the right figures and nothing else? 28 of 32 on the first run and 32 of 32 after two fixes, written up in [findings](../findings.md) finding 16 | Wording, not timing |
| [memory.md](memory.md) | Scripted cases, real models | Does the agent use a creator's real past and resist false claims? Written while building the feature, so not blind | Proof the memory works |
| [dev-v3-full.md](dev-v3-full.md) | Dev | Frozen guard, production prompt | Over-blocking and cost at normal email length |
| [dev-v3-thin.md](dev-v3-thin.md) | Dev | Partial, stopped to save cost | Reference only |
| [dev-v2-full.md](dev-v2-full.md), [dev-v2-thin.md](dev-v2-thin.md) | Dev | Partial, older guard, unpinned hosts | History only |
| [dev-baseline.md](dev-baseline.md) | Dev | First guard, unpinned hosts | History only |

The holdout and dev reports predate the negotiation and booking changes. Dev scores are biased because the guard was tuned against those cases. Raw attempts are in `runs/`.
