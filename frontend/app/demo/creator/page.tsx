import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { demoState } from "@/lib/demo";
import { Avatar, Card, HealthBadge, StageBadge } from "../../creators/ui";
import { createCreator } from "../actions";
import { DemoHeader, Field, INPUT, NoticeFrom } from "../parts";

async function Creators() {
  await connection();
  const { creators, campaigns } = await demoState();
  return (
    <div className="mt-8 grid gap-4 lg:grid-cols-[1.4fr_1fr]">
      <Card title="Pick a creator to play" action={<span className="text-xs text-zinc-400">{creators.length} in the demo</span>}>
        <ul className="divide-y divide-zinc-700/60">
          {creators.map((creator) => (
            <li key={creator.id}>
              <Link href={`/demo/creator/${creator.id}`} className="flex items-center gap-3 py-3">
                <Avatar name={creator.name} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{creator.name}</span>
                  <span className="block truncate text-xs text-zinc-400">
                    {creator.handle} · {creator.campaign}
                  </span>
                </span>
                <span className="flex flex-col items-end gap-1">
                  {creator.lifecycle && <StageBadge stage={creator.lifecycle.stage} />}
                  <HealthBadge label={creator.health.label} />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </Card>
      <Card title="Or join as yourself" tone="yellow">
        <form action={createCreator} className="space-y-4 text-zinc-900 [&_span]:text-zinc-700 [&_input]:bg-white [&_input]:text-zinc-900 [&_select]:bg-white [&_select]:text-zinc-900">
          <input type="hidden" name="back" value="/demo/creator" />
          <input type="hidden" name="open" value="creator" />
          <Field label="Your name"><input name="name" required maxLength={40} placeholder="Sagar" className={INPUT} /></Field>
          <Field label="Your handle"><input name="handle" required pattern="@?[A-Za-z0-9_.]{2,30}" placeholder="@sagarposts" className={INPUT} /></Field>
          <Field label="Campaign">
            <select name="campaignId" className={INPUT}>
              {campaigns.map((campaign) => (
                <option key={campaign.id} value={campaign.id}>
                  {campaign.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Email (optional)" hint="Leave blank to use the in-app inbox only. Add your own address and Charlie also writes to it by real email, and you can reply from there. Use an address you own.">
            <input name="email" type="email" className={INPUT} />
          </Field>
          <button className="rounded-full bg-zinc-900 px-4 py-2 text-sm font-medium text-white">Start as this creator</button>
        </form>
      </Card>
    </div>
  );
}

export default function CreatorListPage({ searchParams }: PageProps<"/demo/creator">) {
  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
      <DemoHeader active="creator" />
      <h1 className="mt-10 text-3xl font-semibold">Creator</h1>
      <p className="mt-2 max-w-2xl text-sm text-zinc-400">
        Play a creator. Ben has an offer he hasn&apos;t answered, Chloe has agreed but not posted, and Amara is live. Or join with your own name.
      </p>
      <Suspense>
        <NoticeFrom searchParams={searchParams} />
      </Suspense>
      <Suspense fallback={<p className="mt-8 text-sm text-zinc-400">Loading…</p>}>
        <Creators />
      </Suspense>
    </main>
  );
}
