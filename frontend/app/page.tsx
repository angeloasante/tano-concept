import Link from "next/link";
import { DemoHeader } from "./demo/parts";

const DOORS = [
  {
    href: "/demo/brand",
    title: "Brand",
    tone: "bg-[#d6e5c9] text-zinc-900",
    text: "Set up a campaign: what it's for, the budget, the most the agent may pay, the commission tiers and the deadline.",
  },
  {
    href: "/demo/creator",
    title: "Creator",
    tone: "bg-[#f4e9b0] text-zinc-900",
    text: "Be a creator. Write to Charlie, the AI partnerships assistant, negotiate, post, watch sales come in, and get a call when your post takes off.",
  },
  {
    href: "/demo/admin",
    title: "Admin",
    tone: "bg-[#232323] text-zinc-100",
    text: "See everything the agent did, what it was stopped from saying and why, and approve the offers it can't make alone.",
  },
] as const;

const STEPS = [
  "Open Creator, pick a creator or make your own, and ask Charlie what they can offer. Push back on the fee.",
  "On an agreed deal, press Post, then add 40 sales. Press Run the agent now.",
  "Add your phone number and tick the box, and the next good news comes as a call, on a weekday between 10:00 and 19:00 UK time.",
  "Skip a week or two and run the agent again to see reminders, follow-ups and commission rises. Then open Admin.",
];

export default function Home() {
  return (
    <div className="min-h-full flex-1 bg-[#161616] text-zinc-100">
      <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
        <DemoHeader active={null} />
        <section className="mt-12 max-w-3xl">
          <p className="text-sm text-zinc-400">A working concept, built for Tano</p>
          <h1 className="mt-2 text-3xl font-semibold sm:text-4xl">An affiliate agent that keeps the relationship going after the first post</h1>
          <p className="mt-4 text-zinc-300">
            It negotiates by email, remembers each creator, reminds them before deadlines, rings them when a post takes off, raises their commission as they sell,
            follows up once and then stops, invites strong creators back, and asks a person before offering anyone a monthly retainer. Code decides when it acts and
            how much it can offer. The model only writes the words, and a guard checks every message before it goes.
          </p>
        </section>

        <div className="mt-10 grid gap-4 md:grid-cols-3">
          {DOORS.map((door) => (
            <Link key={door.href} href={door.href} className={`flex flex-col rounded-3xl p-6 transition hover:-translate-y-0.5 ${door.tone}`}>
              <span className="text-2xl font-semibold">{door.title} ↗</span>
              <span className="mt-3 text-sm">{door.text}</span>
            </Link>
          ))}
        </div>

        <section className="mt-10 grid gap-6 rounded-3xl bg-[#1d1d1d] p-6 md:grid-cols-2">
          <div>
            <h2 className="font-semibold">Try it in three minutes</h2>
            <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-zinc-300">
              {STEPS.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
          <div className="text-sm text-zinc-400">
            <h2 className="font-semibold text-zinc-100">What&apos;s real here</h2>
            <p className="mt-3">
              Real models write every reply, through the same guard the email agent uses, and real calls go to numbers you give. Creators you make get an in-app inbox,
              and if you add your own email, Charlie&apos;s replies come to it as real email and you can answer from there. Sales and posts are buttons, because there&apos;s no shop to connect to. The brand, creators and figures are made up.
            </p>
            <p className="mt-3">Anyone with this link shares the same demo, with a daily cap on model spend and calls. If it looks busy, Admin has a reset.</p>
          </div>
        </section>
      </main>
    </div>
  );
}
