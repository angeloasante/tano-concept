import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { getCreator, isBackendUp, type Deal, type Lifecycle, type Message } from "@/lib/backend";
import { ActionRow, Avatar, Bars, Card, day, Header, HealthBadge, money, StageBadge } from "../ui";

const SOURCE_LABEL: Record<Deal["source"], string> = {
  agent: "From the conversation",
  imported: "From the brand",
  operator: "Entered by a person",
  seeded: "Sample data",
};

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div>
      <p className="text-sm text-zinc-400">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function SummaryList({ title, lines }: { title: string; lines: string[] }) {
  if (lines.length === 0) return null;
  return (
    <div className="mt-4">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-700">{title}</h3>
      <ul className="mt-1.5 space-y-1 text-sm">
        {lines.map((line) => (
          <li key={line}>· {line}</li>
        ))}
      </ul>
    </div>
  );
}

function messageLabel(message: Message, name: string): string {
  if (message.direction === "agent") return message.source === "holding" ? "Agent, holding reply" : "Agent";
  return message.source === "call" ? "Phone call" : name;
}

function LifecyclePanel({ lifecycle }: { lifecycle: Lifecycle }) {
  const { tier, contact } = lifecycle;
  const toNext = tier.nextAtSales === null ? null : Math.max(0, tier.nextAtSales - lifecycle.sales);
  return (
    <div className="mt-8 grid gap-4 lg:grid-cols-3">
      <Card title="Tier and contact" tone="green">
        <p className="text-3xl font-semibold">Tier {tier.tier}</p>
        <p className="text-sm">{tier.commissionPct}% commission</p>
        <p className="mt-2 text-xs text-zinc-700">
          {toNext === null ? "Top tier." : `${toNext} more sales to reach ${tier.nextCommissionPct}%.`} Demo tiers, set per campaign.
        </p>
        <div className="mt-4 space-y-1 text-sm">
          <p>{contact.optedOutAt ? `Opted out on ${day(contact.optedOutAt)}. The agent only answers if they write.` : "The agent may contact them."}</p>
          <p>{contact.callConsentAt && contact.phone ? `Agreed to calls on ${day(contact.callConsentAt)} (${contact.phone}).` : "No consent to calls, so email only."}</p>
        </div>
      </Card>
      <Card title="Coming up" action={<span className="text-xs text-zinc-400">{lifecycle.upcoming.length} scheduled</span>}>
        {lifecycle.upcoming.length === 0 ? <p className="text-sm text-zinc-400">Nothing scheduled.</p> : (
          <ul className="space-y-3">
            {lifecycle.upcoming.map((action) => <ActionRow key={action.id} action={action} />)}
          </ul>
        )}
      </Card>
      <Card title="What the agent did on its own" action={<span className="text-xs text-zinc-400">Newest first</span>}>
        {lifecycle.history.length === 0 ? <p className="text-sm text-zinc-400">Nothing yet.</p> : (
          <ul className="space-y-3">
            {lifecycle.history.slice(0, 8).map((action) => <ActionRow key={action.id} action={action} />)}
          </ul>
        )}
      </Card>
    </div>
  );
}

async function Profile({ params }: { params: Promise<{ id: string }> }) {
  await connection();
  const { id } = await params;
  const [backendUp, creator] = await Promise.all([isBackendUp(), getCreator(id)]);
  if (!creator) notFound();
  const { facts, health } = creator;
  const hasSample = creator.deals.some((deal) => deal.source === "seeded");

  return (
    <>
      <Header backendUp={backendUp} />
      <Link href="/creators" className="mt-8 inline-block text-sm text-zinc-400 hover:text-zinc-200">
        ← All creators
      </Link>

      <div className="mt-4 flex flex-wrap items-center gap-4">
        <Avatar name={creator.name} />
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-3xl font-semibold">{creator.name}</h1>
            <HealthBadge label={health.label} />
            {creator.lifecycle && <StageBadge stage={creator.lifecycle.stage} />}
          </div>
          <p className="mt-1 text-sm text-zinc-400">
            {creator.handle} · {creator.brand} · {creator.email}
          </p>
        </div>
      </div>
      <p className="mt-3 text-sm text-zinc-300">{health.reasons.join(", ")}</p>

      <div className="mt-8 grid grid-cols-2 gap-6 rounded-3xl bg-[#1d1d1d] p-5 sm:grid-cols-4">
        <Stat label="Deals done" value={facts.dealsCompleted} />
        <Stat label="In progress" value={facts.dealsAgreed} />
        <Stat label="Posts" value={facts.posts} />
        <Stat label="Sales" value={facts.sales} />
        <Stat label="Paid to date" value={money(facts.paidGBP)} />
        <Stat label="Calls" value={facts.calls} />
        <Stat label="Avg reply" value={facts.averageReplyHours === null ? "–" : `${Math.round(facts.averageReplyHours)}h`} />
        <Stat label="Last contact" value={day(facts.lastContact)} />
      </div>
      {hasSample && <p className="mt-3 text-xs text-amber-300">Totals include sample data, marked in the deals below.</p>}

      {creator.lifecycle && <LifecyclePanel lifecycle={creator.lifecycle} />}

      <div className="mt-8 grid gap-4 lg:grid-cols-3">
        <Card title="Summary" tone="yellow" action={<span className="text-xs text-zinc-700">{creator.summary_at ? `Updated ${day(creator.summary_at)}` : "Not written yet"}</span>}>
          <p className="text-xs text-zinc-700">Written by a model from past messages. The agent never takes fees, sales or dates from it.</p>
          {creator.summary ? (
            <>
              <SummaryList title="Notes" lines={creator.summary.notes} />
              <SummaryList title="Claimed, not checked" lines={creator.summary.creator_claims} />
              <SummaryList title="Still unanswered" lines={creator.summary.open_questions} />
            </>
          ) : (
            <p className="mt-4 text-sm">It appears once they&apos;ve been quiet for 10 minutes.</p>
          )}
        </Card>

        <Card title="Deals" tone="green" className="lg:col-span-2" action={<span className="text-xs text-zinc-700">{creator.deals.length} in total</span>}>
          {creator.deals.length === 0 ? (
            <p className="text-sm">None yet.</p>
          ) : (
            <>
              <Bars
                tone="light"
                height={110}
                bars={creator.deals.map((deal) => ({ label: deal.campaign_name, value: Number(deal.fee_gbp), display: money(Number(deal.fee_gbp)), detail: `${deal.status}, ${SOURCE_LABEL[deal.source].toLowerCase()}` }))}
              />
              <table className="mt-5 w-full text-left text-sm">
                <thead className="text-xs text-zinc-700">
                  <tr>
                    <th className="pb-2 font-medium">Campaign</th>
                    <th className="pb-2 font-medium">Status</th>
                    <th className="pb-2 text-right font-medium">Fee</th>
                    <th className="pb-2 text-right font-medium">Sales</th>
                    <th className="pb-2 pl-4 font-medium">Where it came from</th>
                  </tr>
                </thead>
                <tbody>
                  {creator.deals.map((deal) => (
                    <tr key={deal.id} className="border-t border-zinc-900/10">
                      <td className="py-2">{deal.campaign_name}</td>
                      <td className="py-2 capitalize">{deal.status}</td>
                      <td className="py-2 text-right tabular-nums">{money(Number(deal.fee_gbp))}</td>
                      <td className="py-2 text-right tabular-nums">{deal.sales ?? "–"}</td>
                      <td className={`py-2 pl-4 ${deal.source === "seeded" ? "font-semibold text-amber-800" : ""}`}>{SOURCE_LABEL[deal.source]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </Card>

        <Card title="Messages, newest first" className="lg:col-span-3" action={<span className="text-xs text-zinc-400">{creator.messages.length} across every campaign</span>}>
          {creator.messages.length === 0 && <p className="text-sm text-zinc-400">None yet.</p>}
          <ul className="space-y-3">
            {creator.messages.map((message) => (
              <li key={message.id} className={`rounded-2xl p-4 ${message.direction === "agent" ? "bg-[#2c2c2c]" : "bg-[#303a2a]"}`}>
                <p className="text-xs text-zinc-400">
                  {messageLabel(message, creator.name)} · {message.campaign} · {day(message.at)}
                </p>
                <p className="mt-1.5 whitespace-pre-wrap text-sm">{message.body}</p>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}

export default function CreatorPage({ params }: PageProps<"/creators/[id]">) {
  return (
    <main className="mx-auto w-full max-w-6xl px-6 py-8">
      <Suspense fallback={<p className="text-sm text-zinc-400">Loading…</p>}>
        <Profile params={params} />
      </Suspense>
    </main>
  );
}
