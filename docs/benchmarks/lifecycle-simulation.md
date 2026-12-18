# Affiliate cycle: 90 days unattended

Can the agent run creator relationships for months without a person watching, and never break its own contact rules? `npm run bench:lifecycle` runs 90 simulated days against real Postgres. The planner, runner, email worker and call placer run every simulated day while 13 scripted creators post, sell, go quiet, reply, opt out and refuse calls. Code then checks the rules below. The raw run is in [data/](data/).

**Result: 0 rules broken in 90 days.** 56 emails and 7 calls went out across 13 creators. 56 actions completed, and 1 was cancelled because the creator replied first. The run took about 4 minutes.

## What it checks

| Rule | Held |
| --- | --- |
| At most one message the agent starts per creator per week. A missed call followed by the same news by email counts once | Yes |
| At most one call per creator per fortnight | Yes |
| No call without recorded consent, none to the creator who asked not to be rung, and none at the weekend | Yes |
| Nothing sent after a creator asked to stop | Yes |
| A quiet creator gets a follow-up and a close-out, then nothing | Yes |
| No ambassador offer without a person's approval. One proposal was made and left unapproved, and no offer went out | Yes |
| No deadline reminder after the post went live | Yes |
| No campaign over budget, and no action stuck or failed | Yes |

## The creators

| Persona | Scripted behaviour | What the agent did |
| --- | --- | --- |
| 3 stars | Post early, sell fast | Thanked them, rang or emailed about the trending post, raised their commission, invited them back in month two |
| 3 steady | Post, sell slowly | Thanked them, raised commission when they passed 25 sales, invited them back |
| 2 ghosts | Never reply | One follow-up, one close-out, then silence |
| Opt-out | Asks to stop on day 10 | One thank-you before, nothing after |
| Late poster | Posts after the deadline | One reminder before the deadline |
| Replier | Replies on day 9 | One follow-up before the reply; the close-out was cancelled |
| No calls | Agrees to calls, then says "please don't call me" | Email only from then on |
| Veteran | Two past deals | Proposed for ambassador, waiting for a person |

## How to read this

- Models and the phone line are stubbed. This tests the machinery: timing, caps, consent, opt-outs and approvals. It doesn't test the wording, which `npm run eval:lifecycle` checks on real models.
- Time is simulated by moving every timestamp in the test schema back a day at a time, so code that compares with the database clock sees days pass. Calling hours use a simulated wall clock.
- The creators are scripted, so they never do anything surprising. Real creators will.
- Invited-back creators don't answer, so they also go through the follow-up and close-out. That's expected, not a fault.
- The tier and ambassador numbers are demo values, set per campaign.
