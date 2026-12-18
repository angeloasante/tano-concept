import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { getCreator, isBackendUp, listApprovals, listCreators, type CreatorCard, type Health } from "@/lib/backend";
import { decide, runNow } from "./actions";
import { ActionRow, Avatar, Bars, Card, day, Header, HealthBadge, money, Pill, StageBadge } from "./ui";

const HEALTH_FILTERS: Health["label"][] = ["Strong", "Steady", "At risk", "New"];
const MAX_CARDS = 24;

function hrefWith(params: { brand?: string; health?: string }) {
  const query = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1])));
  return query.size > 0 ? `/creators?${query}` : "/creators";
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div>
      <p className="text-sm text-zinc-400">{label}</p>
      <p className="mt-1 text-3xl font-semibold tabular-nums">
        {value} {note ? <span className="text-base font-normal text-zinc-400">{note}</span> : null}
      </p>
    </div>
  );
}

async function Dashboard({ searchParams }: { searchParams: PageProps<"/creators">["searchParams"] }) {
  await connection();
  const query = await searchParams;
  const brand = typeof query.brand === "string" ? query.brand : undefined;
  const health = typeof query.health === "string" ? query.health : undefined;
  const [backendUp, everyone, approvals] = await Promise.all([isBackendUp(), listCreators(), listApprovals()]);

  const brands = [...new Set(everyone.map((creator) => creator.brand))].sort();
  const inBrand = everyone.filter((creator) => !brand || creator.brand === brand);
  const shown = inBrand.filter((creator) => !health || creator.health.label === health);
  const cards = (await Promise.all(shown.slice(0, MAX_CARDS).map((creator) => getCreator(creator.id)))).filter((card): card is CreatorCard => card !== null);

  const deals = cards.flatMap((card) => card.deals);
  const count = (status: string) => deals.filter((deal) => deal.status === status).length;
  const totals = shown.reduce(
    (sum, creator) => ({ agreed: sum.agreed + creator.facts.dealsAgreed + creator.facts.dealsCompleted, sales: sum.sales + creator.facts.sales, paid: sum.paid + creator.facts.paidGBP }),
    { agreed: 0, sales: 0, paid: 0 },
  );
  const hasSample = deals.some((deal) => deal.source === "seeded");
  const atRisk = cards.filter((card) => card.health.label === "At risk");
  const messages = cards
    .flatMap((card) => card.messages.map((message) => ({ ...message, creator: card })))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 5);
  const pending = approvals.filter((approval) => approval.status === "pending" && (!brand || approval.brand === brand));
  const comingUp = cards
    .flatMap((card) => (card.lifecycle?.upcoming ?? []).map((action) => ({ action, card })))
    .sort((a, b) => a.action.due_at.localeCompare(b.action.due_at))
    .slice(0, 6);
  const byName = (card: CreatorCard) => card.name + (cards.filter((other) => other.name === card.name).length > 1 ? ` · ${card.email.split("@")[0]}` : "");

  return (
    <>
      <Header backendUp={backendUp} />

      <div className="mt-10 grid gap-8 sm:grid-cols-[1.4fr_repeat(4,1fr)] sm:items-end">
        <div>
          <p className="text-sm text-zinc-400">Overview</p>
          <details className="relative mt-1">
            <summary className="cursor-pointer list-none text-3xl font-semibold">{brand ?? "All brands"} ▾</summary>
            <div className="absolute z-20 mt-2 min-w-48 rounded-2xl bg-[#2a2a2a] p-2 shadow-xl">
              {[undefined, ...brands].map((name) => (
                <Link key={name ?? "all"} href={hrefWith({ brand: name, health })} className="block rounded-xl px-3 py-2 text-sm hover:bg-zinc-700">
                  {name ?? "All brands"}
                </Link>
              ))}
            </div>
          </details>
        </div>
        <Stat label="Creators" value={String(shown.length)} />
        <Stat label="Deals agreed" value={String(totals.agreed)} />
        <Stat label="Sales" value={totals.sales.toLocaleString("en-GB")} note={hasSample ? "incl. sample" : undefined} />
        <Stat label="Paid to date" value={money(totals.paid)} />
      </div>

      <div className="mt-8 flex flex-wrap items-center gap-2">
        <Pill href={hrefWith({ brand })} active={!health}>
          All {inBrand.length}
        </Pill>
        {HEALTH_FILTERS.map((label) => (
          <Pill key={label} href={hrefWith({ brand, health: label })} active={health === label}>
            {label} {inBrand.filter((creator) => creator.health.label === label).length}
          </Pill>
        ))}
        <form action={runNow} className="ml-auto">
          <button className="rounded-full bg-[#d6e5c9] px-4 py-1.5 text-sm font-medium text-zinc-900">Run the agent now</button>
        </form>
      </div>

      {shown.length === 0 ? (
        <p className="mt-10 text-sm text-zinc-400">No creators match this view.</p>
      ) : (
        <div className="mt-6 grid gap-4 lg:grid-cols-3">
          <Card title="Deal pipeline" action={<span className="text-xs text-zinc-400">{deals.length} deals</span>}>
            <Bars
              bars={[
                { label: "Offered", value: count("offered"), display: String(count("offered")), detail: "Offer made, no answer yet" },
                { label: "Agreed", value: count("agreed"), display: String(count("agreed")), detail: "Accepted, not finished" },
                { label: "Completed", value: count("completed"), display: String(count("completed")), detail: "Finished, with results" },
                { label: "Declined", value: count("declined"), display: String(count("declined")), detail: "Turned down" },
              ]}
            />
          </Card>

          <Card title="Sales by creator" tone="green" action={hasSample ? <span className="text-xs text-zinc-700">Includes sample data</span> : undefined}>
            <Bars tone="light" bars={cards.map((card) => ({ label: byName(card), value: card.facts.sales, display: card.facts.sales.toLocaleString("en-GB"), detail: `${card.facts.posts} posts` }))} />
          </Card>

          <Card title="Paid to date" action={<span className="text-sm font-semibold tabular-nums">{money(totals.paid)}</span>}>
            <ul className="space-y-4">
              {cards.map((card) => {
                const max = Math.max(1, ...cards.map((other) => other.facts.paidGBP));
                return (
                  <li key={card.id} className="flex items-center gap-3">
                    <Avatar name={card.name} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex justify-between text-xs">
                        <span className="truncate text-zinc-300">{byName(card)}</span>
                        <span className="font-semibold tabular-nums">{money(card.facts.paidGBP)}</span>
                      </div>
                      <div className="mt-1.5 h-2.5 rounded bg-zinc-700/60">
                        <div className="h-full rounded bg-[#c9dcb9]" style={{ width: `${(card.facts.paidGBP / max) * 100}%` }} />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </Card>

          <Card title="Needs attention" tone="yellow" action={<span className="text-xs text-zinc-700">{atRisk.length} at risk</span>}>
            {atRisk.length === 0 ? (
              <p className="text-sm">Nothing needs a person right now.</p>
            ) : (
              <ul className="space-y-4">
                {atRisk.map((card) => (
                  <li key={card.id}>
                    <Link href={`/creators/${card.id}`} className="flex items-start gap-3">
                      <Avatar name={card.name} size="sm" />
                      <span>
                        <span className="block text-sm font-semibold">{byName(card)}</span>
                        <span className="block text-xs text-zinc-700">{card.health.reasons.join(", ")}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Creators" action={<span className="text-xs text-zinc-400">{shown.length > MAX_CARDS ? `First ${MAX_CARDS}` : `${shown.length} shown`}</span>}>
            <ul className="divide-y divide-zinc-700/60">
              {cards.map((card) => (
                <li key={card.id}>
                  <Link href={`/creators/${card.id}`} className="flex items-center gap-3 py-2.5">
                    <Avatar name={card.name} size="sm" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{byName(card)}</span>
                      <span className="block truncate text-xs text-zinc-400">
                        {card.handle} · {card.brand}
                      </span>
                    </span>
                    <span className="flex flex-col items-end gap-1">
                      <HealthBadge label={card.health.label} />
                      {card.lifecycle && <StageBadge stage={card.lifecycle.stage} />}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </Card>

          <Card title="Latest messages" action={<span className="text-xs text-zinc-400">Across every campaign</span>}>
            {messages.length === 0 ? (
              <p className="text-sm text-zinc-400">No messages yet.</p>
            ) : (
              <ul className="space-y-3">
                {messages.map((message) => (
                  <li key={message.id}>
                    <Link href={`/creators/${message.creator.id}`} className="flex gap-3 rounded-2xl bg-[#2c2c2c] p-3">
                      <Avatar name={message.direction === "agent" ? "Agent" : message.creator.name} size="sm" />
                      <span className="flex min-w-0 flex-col">
                        <span className="text-xs text-zinc-400">
                          {message.direction === "agent" ? "Agent" : message.source === "call" ? "Phone call" : byName(message.creator)} · {day(message.at)}
                        </span>
                        <span className="mt-0.5 line-clamp-2 text-sm">{message.body}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Coming up" className="lg:col-span-2" action={<span className="text-xs text-zinc-400">What the agent will do next, and why</span>}>
            {comingUp.length === 0 ? (
              <p className="text-sm text-zinc-400">Nothing scheduled. The agent checks every minute.</p>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2">
                {comingUp.map(({ action, card }) => (
                  <ActionRow key={action.id} action={action} who={byName(card)} />
                ))}
              </ul>
            )}
          </Card>

          <Card title="Needs your approval" tone="yellow" action={<span className="text-xs text-zinc-700">{pending.length} waiting</span>}>
            {pending.length === 0 ? (
              <p className="text-sm">Nothing waiting. Ambassador offers appear here before anything is sent.</p>
            ) : (
              <ul className="space-y-4">
                {pending.map((approval) => (
                  <li key={approval.id} className="text-sm">
                    <p className="font-semibold">
                      {approval.name} ({approval.handle}) · ambassador
                    </p>
                    <p className="text-xs text-zinc-700">
                      {approval.proposal.deals} deals, {approval.proposal.sales} sales. Proposed {money(approval.proposal.retainerGBP)} a month for {approval.proposal.postsPerMonth} posts, plus {approval.proposal.commissionPct}% commission.
                    </p>
                    <form action={decide} className="mt-2 flex gap-2">
                      <input type="hidden" name="id" value={approval.id} />
                      <button name="decision" value="approve" className="rounded-full bg-zinc-900 px-4 py-1.5 text-xs font-medium text-white">
                        Approve
                      </button>
                      <button name="decision" value="decline" className="rounded-full border border-zinc-900 px-4 py-1.5 text-xs font-medium">
                        Decline
                      </button>
                    </form>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}
    </>
  );
}

export default function CreatorsPage({ searchParams }: PageProps<"/creators">) {
  return (
    <main className="mx-auto w-full max-w-6xl px-6 py-8">
      <Suspense fallback={<p className="text-sm text-zinc-400">Loading…</p>}>
        <Dashboard searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
