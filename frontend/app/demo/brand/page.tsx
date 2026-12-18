import { connection } from "next/server";
import { Suspense } from "react";
import { demoState } from "@/lib/demo";
import { Card, day, money } from "../../creators/ui";
import { createCampaign } from "../actions";
import { DemoHeader, Field, INPUT, NoticeFrom } from "../parts";

async function Campaigns() {
  await connection();
  const { campaigns, creators } = await demoState();
  return (
    <Card title="Campaigns" action={<span className="text-xs text-zinc-400">{campaigns.length} in the demo</span>}>
      <ul className="space-y-3">
        {campaigns.map((campaign) => {
          const joined = creators.filter((c) => c.campaign === campaign.name).length;
          const tiers = campaign.rules.tiers;
          return (
            <li key={campaign.id} className="rounded-2xl bg-[#2c2c2c] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-semibold">{campaign.name}</p>
                <span className="text-xs text-zinc-400">{campaign.open ? "Open: past creators are invited back" : "Invite only"}</span>
              </div>
              <p className="mt-1 text-sm text-zinc-300">
                {campaign.brief?.campaign.deliverables} · {campaign.brief?.campaign.product}
              </p>
              <dl className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                <div><dt className="text-zinc-500">Budget</dt><dd>{money(Number(campaign.budget_gbp))}, {money(Number(campaign.reserved_gbp))} held</dd></div>
                <div><dt className="text-zinc-500">Most per creator</dt><dd>{money(campaign.brief?.maxFeeGBP ?? 0)}, never shown to them</dd></div>
                <div><dt className="text-zinc-500">Commission</dt><dd>{tiers.map((t) => `${t.commissionPct}%${t.fromSales ? ` from ${t.fromSales} sales` : ""}`).join(", ")}</dd></div>
                <div><dt className="text-zinc-500">Posts due</dt><dd>{day(campaign.posts_due_at)}</dd></div>
              </dl>
              <p className="mt-2 text-xs text-zinc-500">{joined} creator{joined === 1 ? "" : "s"} in this campaign</p>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

export default function BrandPage({ searchParams }: PageProps<"/demo/brand">) {
  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
      <DemoHeader active="brand" />
      <h1 className="mt-10 text-3xl font-semibold">Brand: Petal &amp; Post</h1>
      <p className="mt-2 max-w-2xl text-sm text-zinc-400">
        A brand sets the rules once. The agent negotiates inside them and never sees the real limit, only how far it may go in each reply.
      </p>
      <Suspense>
        <NoticeFrom searchParams={searchParams} />
      </Suspense>
      <div className="mt-8 grid gap-4 lg:grid-cols-2">
        <Suspense fallback={<p className="text-sm text-zinc-400">Loading…</p>}>
          <Campaigns />
        </Suspense>
        <Card title="New campaign" tone="green">
          <form action={createCampaign} className="space-y-4 text-zinc-900 [&_span]:text-zinc-700 [&_input]:bg-white [&_input]:text-zinc-900 [&_textarea]:bg-white [&_textarea]:text-zinc-900">
            <input type="hidden" name="back" value="/demo/brand" />
            <Field label="Name"><input name="name" required maxLength={60} defaultValue="Summer garden" className={INPUT} /></Field>
            <Field label="What creators get"><input name="product" required maxLength={120} defaultValue="A summer garden bouquet, delivered free" className={INPUT} /></Field>
            <Field label="What they post"><input name="deliverables" required maxLength={80} defaultValue="1 Instagram reel" className={INPUT} /></Field>
            <Field label="Facts the agent may promise, one per line" hint="Anything not here, it can't commit to.">
              <textarea name="facts" rows={3} className={INPUT} defaultValue={"The bouquet is delivered within 3 days of agreeing\nPayment is made within 30 days of the reel going live"} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Total budget (£)"><input name="budgetGBP" type="number" min={500} max={50000} defaultValue={5000} className={INPUT} /></Field>
              <Field label="Most per creator (£)" hint="Never shown to creators."><input name="maxFeeGBP" type="number" min={50} max={2000} defaultValue={400} className={INPUT} /></Field>
              <Field label="Commission to start (%)"><input name="tier1Pct" type="number" step="0.5" min={0} max={20} defaultValue={10} className={INPUT} /></Field>
              <Field label="Raised commission (%)"><input name="tier2Pct" type="number" step="0.5" min={0} max={25} defaultValue={12} className={INPUT} /></Field>
              <Field label="Raised after this many sales"><input name="tier2FromSales" type="number" min={5} max={500} defaultValue={25} className={INPUT} /></Field>
              <Field label="Posts due in (days)"><input name="postsDueInDays" type="number" min={3} max={60} defaultValue={14} className={INPUT} /></Field>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="open" className="mt-1" />
              <span>Open: invite back creators who did well before. The agent writes to them the next time it runs.</span>
            </label>
            <button className="rounded-full bg-zinc-900 px-4 py-2 text-sm font-medium text-white">Create campaign</button>
          </form>
        </Card>
      </div>
    </main>
  );
}
