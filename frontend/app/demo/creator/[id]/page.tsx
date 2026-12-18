import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { demoCreator, type DemoCreatorCard } from "@/lib/demo";
import { ActionRow, Card, money, StageBadge } from "../../../creators/ui";
import { addSales, completeDeal, postContent, runAgent, sendMessage, setContact, skipDays } from "../../actions";
import { BUTTON, DemoHeader, INPUT, NoticeFrom, QUIET_BUTTON } from "../../parts";
import { AutoRefresh } from "../../refresh";

const when = (value: string) =>
  new Date(value).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });

function Inbox({ creator, back }: { creator: DemoCreatorCard; back: string }) {
  // Newest first in a reversed column, so the inbox opens at the latest message without any script.
  const messages = creator.messages;
  return (
    <Card title={`Inbox: ${creator.conversation?.campaign ?? ""}`} className="lg:row-span-2" action={<span className="text-xs text-zinc-400">You are {creator.name}</span>}>
      <ul className="flex max-h-[32rem] flex-col-reverse gap-3 overflow-y-auto pr-1">
        {creator.agentWriting && <li className="text-sm text-zinc-400">Charlie is writing…</li>}
        {messages.map((message) => {
          const mine = message.direction === "creator";
          return (
            <li key={message.id} className={`max-w-[85%] rounded-2xl p-3 text-sm ${mine ? "ml-auto bg-[#303a2a]" : "bg-[#2c2c2c]"}`}>
              <p className="text-xs text-zinc-400">
                {mine ? (message.source === "call" ? "Phone call" : "You") : "Charlie, AI assistant"} · {when(message.at)}
              </p>
              <p className="mt-1 whitespace-pre-wrap">{message.body}</p>
            </li>
          );
        })}
      </ul>
      {creator.conversation && (
        <form action={sendMessage} className="mt-4 flex flex-col gap-2 sm:flex-row">
          <input type="hidden" name="back" value={back} />
          <input type="hidden" name="id" value={creator.conversation.id} />
          <textarea name="body" required maxLength={2000} rows={2} placeholder="Write as the creator, for example: That's a bit low, I usually get £600." className={`${INPUT} mt-0 flex-1`} />
          <button className={BUTTON}>Send</button>
        </form>
      )}
    </Card>
  );
}

function Controls({ creator, back }: { creator: DemoCreatorCard; back: string }) {
  const deal = creator.deals[0];
  return (
    <Card title="Make things happen" tone="green">
      <p className="text-xs text-zinc-700">There&apos;s no shop or Instagram to connect to, so these buttons play the part.</p>
      {deal ? (
        <div className="mt-3 space-y-3 text-sm">
          <p>
            Deal: <strong className="capitalize">{deal.status}</strong>, {money(Number(deal.fee_gbp))}
            {deal.commission_pct ? ` + ${Number(deal.commission_pct)}%` : ""}, {deal.sales ?? 0} sales
            {deal.discount_code ? `, code ${deal.discount_code}` : ""}
          </p>
          <div className="flex flex-wrap gap-2">
            {deal.status === "agreed" && !deal.post_url && (
              <form action={postContent}>
                <input type="hidden" name="back" value={back} />
                <input type="hidden" name="id" value={deal.id} />
                <button className="rounded-full bg-zinc-900 px-4 py-2 text-sm font-medium text-white">Post the content</button>
              </form>
            )}
            {deal.status === "agreed" && deal.post_url && (
              <>
                {[5, 40].map((add) => (
                  <form key={add} action={addSales}>
                    <input type="hidden" name="back" value={back} />
                    <input type="hidden" name="id" value={deal.id} />
                    <input type="hidden" name="add" value={add} />
                    <button className="rounded-full bg-zinc-900 px-4 py-2 text-sm font-medium text-white">Add {add} sales</button>
                  </form>
                ))}
                <form action={completeDeal}>
                  <input type="hidden" name="back" value={back} />
                  <input type="hidden" name="id" value={deal.id} />
                  <button className="rounded-full border border-zinc-900 px-4 py-2 text-sm font-medium">Finish the campaign</button>
                </form>
              </>
            )}
            {deal.status === "offered" && <p className="text-xs text-zinc-700">Agree a fee in the inbox first, for example &ldquo;Yes, that works for me&rdquo;.</p>}
          </div>
        </div>
      ) : (
        <p className="mt-3 text-sm">No offer yet. Ask Charlie what they can offer.</p>
      )}
      <div className="mt-5 flex flex-wrap gap-2 border-t border-zinc-900/10 pt-4">
        <form action={runAgent}>
          <input type="hidden" name="back" value={back} />
          <button className="rounded-full bg-zinc-900 px-4 py-2 text-sm font-medium text-white">Run the agent now</button>
        </form>
        {[3, 7].map((days) => (
          <form key={days} action={skipDays}>
            <input type="hidden" name="back" value={back} />
            <input type="hidden" name="days" value={days} />
            <button className="rounded-full border border-zinc-900 px-4 py-2 text-sm font-medium">Skip {days} days</button>
          </form>
        ))}
      </div>
      <p className="mt-2 text-xs text-zinc-700">The agent also runs by itself every minute. Skipping moves the whole demo forward, for everyone using it.</p>
    </Card>
  );
}

function Contact({ creator, back }: { creator: DemoCreatorCard; back: string }) {
  const contact = creator.lifecycle?.contact;
  return (
    <Card title="Calls">
      {contact?.optedOutAt ? (
        <p className="text-sm text-zinc-300">This creator opted out. The agent only answers if they write.</p>
      ) : (
        <>
          <p className="text-sm text-zinc-300">
            {contact?.callConsentAt && contact.phone ? `Charlie may ring ${contact.phone} with good news and reminders.` : "Add your number and Charlie can ring you with good news and reminders, instead of emailing."}
          </p>
          <form action={setContact} className="mt-3 space-y-2">
            <input type="hidden" name="back" value={back} />
            <input type="hidden" name="id" value={creator.id} />
            <input name="phone" type="tel" placeholder="+44 7700 900123" className={INPUT} />
            <label className="flex items-start gap-2 text-xs text-zinc-300">
              <input type="checkbox" name="consent" required className="mt-0.5" />
              <span>I agree to a disclosed AI calling this number about this demo. Calls are recorded, go out on weekdays between 10:00 and 19:00 UK time, and each number is rung at most once a day.</span>
            </label>
            <button className={QUIET_BUTTON}>Save</button>
          </form>
        </>
      )}
      {creator.calls.length > 0 && (
        <ul className="mt-4 space-y-2 text-xs text-zinc-400">
          {creator.calls.map((call) => (
            <li key={call.id}>
              {when(call.created_at)}: {call.status === "ended" ? (call.transcript?.some((t) => t.role === "creator") ? "answered" : "not answered") : call.status}
              {call.ended_reason && call.status === "failed" ? `, ${call.ended_reason}` : ""}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

async function Creator({ params }: { params: Promise<{ id: string }> }) {
  await connection();
  const { id } = await params;
  const creator = await demoCreator(id);
  if (!creator) notFound();
  const back = `/demo/creator/${creator.id}`;
  const lifecycle = creator.lifecycle;
  return (
    <>
      <AutoRefresh everyMs={creator.agentWriting ? 2500 : 6000} />
      <div className="mt-8 flex flex-wrap items-center gap-3">
        <h1 className="text-3xl font-semibold">{creator.name}</h1>
        {lifecycle && <StageBadge stage={lifecycle.stage} />}
        {lifecycle?.tier.commissionPct !== undefined && <span className="text-sm text-zinc-400">Tier {lifecycle.tier.tier}, {lifecycle.tier.commissionPct}% commission</span>}
      </div>
      <p className="mt-1 text-sm text-zinc-400">
        {creator.handle} · {creator.email}
      </p>
      <div className="mt-6 grid gap-4 lg:grid-cols-[1.3fr_1fr]">
        <Inbox creator={creator} back={back} />
        <div className="space-y-4">
          <Controls creator={creator} back={back} />
          <Contact creator={creator} back={back} />
          <Card title="What the agent will do next" action={<span className="text-xs text-zinc-400">and why</span>}>
            {lifecycle?.upcoming.length ? (
              <ul className="space-y-3">{lifecycle.upcoming.map((action) => <ActionRow key={action.id} action={action} />)}</ul>
            ) : (
              <p className="text-sm text-zinc-400">Nothing scheduled. Post, add sales or skip a few days to give it a reason.</p>
            )}
            {lifecycle && lifecycle.history.length > 0 && (
              <>
                <h3 className="mt-5 text-xs font-semibold uppercase tracking-wide text-zinc-500">Already done</h3>
                <ul className="mt-2 space-y-3">{lifecycle.history.slice(0, 5).map((action) => <ActionRow key={action.id} action={action} />)}</ul>
              </>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}

export default function CreatorPage({ params, searchParams }: PageProps<"/demo/creator/[id]">) {
  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
      <DemoHeader active="creator" />
      <Link href="/demo/creator" className="mt-8 inline-block text-sm text-zinc-400 hover:text-zinc-200">
        ← All creators
      </Link>
      <Suspense>
        <NoticeFrom searchParams={searchParams} />
      </Suspense>
      <Suspense fallback={<p className="mt-8 text-sm text-zinc-400">Loading…</p>}>
        <Creator params={params} />
      </Suspense>
    </main>
  );
}
