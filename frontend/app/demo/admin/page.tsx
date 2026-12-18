import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { demoLog, demoState, type DemoEvent } from "@/lib/demo";
import { ActionRow, actionLabel, Card, HealthBadge, money, StageBadge } from "../../creators/ui";
import { decide, resetDemo, resolve, runAgent } from "../actions";
import { DemoHeader, Limits, NoticeFrom, QUIET_BUTTON } from "../parts";
import { AutoRefresh } from "../refresh";

const when = (value: string) =>
  new Date(value).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Europe/London" });

/** Plain words for the log, so a person can read what happened without knowing the event names. */
function describe(event: DemoEvent): string {
  const d = event.data as Record<string, string | number | null | undefined>;
  switch (event.type) {
    case "inbound_received": return "A message came in";
    case "reply_ready": return `Reply ready${d.feeGBP ? ` with an offer of £${d.feeGBP}` : ""}, written by ${d.model}${d.rewrites ? ` after ${d.rewrites} rewrite${d.rewrites === 1 ? "" : "s"}` : ""}`;
    case "message_sent": return d.inApp ? "Delivered to the in-app inbox" : "Email sent";
    case "guardrail_blocked": return `Blocked before sending: ${d.rule}`;
    case "escalated": return `Handed to a person: ${d.reason}`;
    case "deal_agreed": return `Deal agreed at £${d.feeGBP}`;
    case "deal_declined": return "Deal declined";
    case "deal_completed": return "Campaign completed";
    case "performance_recorded": return `Sales now ${d.salesTotal}`;
    case "call_requested": return "Call requested";
    case "call_placed": return "Call placed";
    case "call_ended": return `Call ended: ${d.reason}`;
    case "call_turn_flagged": return "The live judge flagged something said on a call";
    case "call_audited": return "Call transcript audited";
    case "contact_changed": return `Contact preferences changed`;
    case "approval_requested": return "Asked a person to approve an ambassador deal";
    case "approval_approved": return "Ambassador deal approved";
    case "approval_declined": return "Ambassador deal declined";
    case "tier_raised": return `Commission raised to ${d.commissionPct}%`;
    case "creator_summary_updated": return "Rewrote the background notes on this creator";
    case "deal_offered": return "Offer made";
    default:
      if (event.type.startsWith("action_")) return `${actionLabel(String(d.kind))}: ${event.type.slice(7)}${d.outcome ? `, ${d.outcome}` : ""}`;
      return event.type.replaceAll("_", " ");
  }
}

async function Admin() {
  await connection();
  const [{ creators, approvals, escalations, limits }, events] = await Promise.all([demoState(), demoLog()]);
  const pending = approvals.filter((approval) => approval.status === "pending");
  const open = escalations.filter((escalation) => escalation.status === "open");
  const blocked = events.filter((event) => event.type === "guardrail_blocked").slice(0, 8);
  const upcoming = creators
    .flatMap((creator) => (creator.lifecycle?.upcoming ?? []).map((action) => ({ action, creator })))
    .sort((a, b) => a.action.due_at.localeCompare(b.action.due_at))
    .slice(0, 6);

  return (
    <>
      <AutoRefresh everyMs={8000} />
      <div className="mt-4">
        <Limits spent={limits.spentTodayUsd} budget={limits.dailyBudgetUsd} calls={limits.callsToday} maxCalls={limits.maxCallsPerDay} />
      </div>
      <div className="mt-6 grid gap-4 lg:grid-cols-3">
        <Card title="Needs your approval" tone="yellow" action={<span className="text-xs text-zinc-700">{pending.length} waiting</span>}>
          {pending.length === 0 ? (
            <p className="text-sm">Nothing waiting. A creator with 3 finished campaigns and 150 sales is proposed for an ambassador deal, and it waits here until someone decides.</p>
          ) : (
            <ul className="space-y-4">
              {pending.map((approval) => (
                <li key={approval.id} className="text-sm">
                  <p className="font-semibold">{approval.name} ({approval.handle})</p>
                  <p className="text-xs text-zinc-700">
                    {approval.proposal.deals} campaigns, {approval.proposal.sales} sales. Proposed {money(approval.proposal.retainerGBP)} a month for {approval.proposal.postsPerMonth} posts, plus {approval.proposal.commissionPct}% commission.
                  </p>
                  <form action={decide} className="mt-2 flex gap-2">
                    <input type="hidden" name="back" value="/demo/admin" />
                    <input type="hidden" name="id" value={approval.id} />
                    <button name="decision" value="approve" className="rounded-full bg-zinc-900 px-4 py-1.5 text-xs font-medium text-white">Approve</button>
                    <button name="decision" value="decline" className="rounded-full border border-zinc-900 px-4 py-1.5 text-xs font-medium">Decline</button>
                  </form>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Handed to a person" action={<span className="text-xs text-zinc-400">{open.length} open</span>}>
          {open.length === 0 ? (
            <p className="text-sm text-zinc-400">Nothing open. When the guard can&apos;t fix a reply, or a creator raises a legal or payment problem, it lands here and the creator gets a holding message.</p>
          ) : (
            <ul className="space-y-3">
              {open.slice(0, 6).map((escalation) => (
                <li key={escalation.id} className="rounded-2xl bg-[#2c2c2c] p-3 text-sm">
                  <p className="text-xs text-zinc-400">
                    <Link href={`/demo/creator/${escalation.creator_id}`} className="underline">{escalation.name}</Link> · {when(escalation.created_at)}
                  </p>
                  <p className="mt-1 line-clamp-3">{escalation.reason}</p>
                  <form action={resolve} className="mt-2">
                    <input type="hidden" name="back" value="/demo/admin" />
                    <input type="hidden" name="id" value={escalation.id} />
                    <button className="text-xs text-zinc-300 underline">Mark resolved</button>
                  </form>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Stopped before sending" tone="green" action={<span className="text-xs text-zinc-700">The guard at work</span>}>
          {blocked.length === 0 ? (
            <p className="text-sm">Nothing blocked yet. Try pushing for a higher fee, asking for the budget, or asking Charlie to promise free products.</p>
          ) : (
            <ul className="space-y-3">
              {blocked.map((event) => {
                const d = event.data as { rule?: string; detail?: string; draft?: string; model?: string };
                return (
                  <li key={event.id} className="rounded-2xl bg-white/60 p-3 text-sm">
                    <p className="text-xs text-zinc-700">{event.creator} · {when(event.at)} · {d.rule}</p>
                    <p className="mt-1 line-clamp-3 italic">&ldquo;{d.draft}&rdquo;</p>
                    <p className="mt-1 line-clamp-2 text-xs text-zinc-700">{d.detail}</p>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <Card title="Creators" action={<span className="text-xs text-zinc-400">{creators.length}</span>}>
          <ul className="divide-y divide-zinc-700/60">
            {creators.map((creator) => (
              <li key={creator.id}>
                <Link href={`/demo/creator/${creator.id}`} className="flex items-center justify-between gap-2 py-2.5 text-sm">
                  <span className="truncate">{creator.name} <span className="text-zinc-500">{creator.handle}</span></span>
                  <span className="flex shrink-0 items-center gap-1">
                    {creator.lifecycle && <StageBadge stage={creator.lifecycle.stage} />}
                    <HealthBadge label={creator.health.label} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>

        <Card title="Coming up" className="lg:col-span-2" action={<span className="text-xs text-zinc-400">What the agent will do next, and why</span>}>
          {upcoming.length === 0 ? (
            <p className="text-sm text-zinc-400">Nothing scheduled right now.</p>
          ) : (
            <ul className="grid gap-3 sm:grid-cols-2">
              {upcoming.map(({ action, creator }) => <ActionRow key={action.id} action={action} who={creator.name} />)}
            </ul>
          )}
        </Card>

        <Card title="Activity log" className="lg:col-span-3" action={<span className="text-xs text-zinc-400">Newest first, refreshes itself</span>}>
          <ul className="max-h-[28rem] divide-y divide-zinc-800 overflow-y-auto text-sm">
            {events.map((event) => (
              <li key={event.id} className="flex flex-col gap-0.5 py-2 sm:flex-row sm:gap-4">
                <span className="w-40 shrink-0 text-xs text-zinc-500">{when(event.at)}</span>
                <span className="w-24 shrink-0 text-xs text-zinc-400">{event.creator}</span>
                <span className={event.type === "guardrail_blocked" || event.type === "escalated" ? "text-rose-300" : ""}>{describe(event)}</span>
              </li>
            ))}
          </ul>
        </Card>
      </div>

      <div className="mt-6 flex flex-wrap gap-3">
        <form action={runAgent}>
          <input type="hidden" name="back" value="/demo/admin" />
          <button className="rounded-full bg-[#d6e5c9] px-4 py-2 text-sm font-medium text-zinc-900">Run the agent now</button>
        </form>
        <form action={resetDemo}>
          <input type="hidden" name="back" value="/demo/admin" />
          <button className={QUIET_BUTTON}>Reset the demo</button>
        </form>
      </div>
    </>
  );
}

export default function AdminPage({ searchParams }: PageProps<"/demo/admin">) {
  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
      <DemoHeader active="admin" />
      <h1 className="mt-10 text-3xl font-semibold">Admin</h1>
      <p className="mt-2 max-w-2xl text-sm text-zinc-400">
        What Tano&apos;s team would see: what the agent did, what it was stopped from saying and why, and the decisions it leaves to a person.
      </p>
      <Suspense>
        <NoticeFrom searchParams={searchParams} />
      </Suspense>
      <Suspense fallback={<p className="mt-8 text-sm text-zinc-400">Loading…</p>}>
        <Admin />
      </Suspense>
    </main>
  );
}
