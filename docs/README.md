# Documentation

Records of what we tested, what we found and what is still unproven.

| Document | What it covers |
| --- | --- |
| [findings.md](findings.md) | **Start here.** Current conclusions, bugs found by testing, and open gaps |
| [problem-2-design.md](problem-2-design.md) | How the router, guardrails and durable queue work |
| [evaluations/negotiation.md](evaluations/negotiation.md) | How the agent bargains across models |
| [evaluations/offer-rules.md](evaluations/offer-rules.md) | The offer rules blocking real model output |
| [evaluations/memory.md](evaluations/memory.md) | Whether the agent uses a creator's real past, and resists false claims about it |
| [evaluations/voice.md](evaluations/voice.md) | Call speed, and which model hosts to use on a call |
| [evaluations/](evaluations/) | Model and guardrail evaluation reports, with raw attempts under `runs/`. Its README says which ones count |
| [benchmarks/lifecycle-simulation.md](benchmarks/lifecycle-simulation.md) | 90 days of the affiliate cycle with nobody watching |
| [benchmarks/](benchmarks/) | Failure and performance benchmarks |

## Rules for this folder

- Reports marked "Generated" come from a script. Change the script and rerun it rather than editing the report.
- Every figure should trace back to a raw file in this folder or a command that reproduces it.
- Label partial or tuned results as such. Only a first run of the holdout set counts as an unbiased score.
- All brands, creators and figures in the test cases are invented.
