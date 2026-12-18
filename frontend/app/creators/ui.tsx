import Link from "next/link";
import type { ReactNode } from "react";
import type { Health, ScheduledAction, Stage } from "@/lib/backend";

export const money = (value: number) => `£${value.toLocaleString("en-GB", { maximumFractionDigits: 0 })}`;

export const day = (value: string | null) =>
  value ? new Date(value).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "Never";

/** A dot and the word, so health is never told by colour alone. */
const HEALTH: Record<Health["label"], { dot: string; ring: string }> = {
  Strong: { dot: "bg-emerald-400", ring: "border-emerald-400/40" },
  Steady: { dot: "bg-sky-400", ring: "border-sky-400/40" },
  "At risk": { dot: "bg-rose-400", ring: "border-rose-400/40" },
  New: { dot: "bg-zinc-400", ring: "border-zinc-400/40" },
};

export function HealthBadge({ label, tone = "dark" }: { label: Health["label"]; tone?: "dark" | "light" }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${HEALTH[label].ring} ${tone === "dark" ? "text-zinc-100" : "text-zinc-900"}`}>
      <span className={`size-1.5 rounded-full ${HEALTH[label].dot}`} aria-hidden />
      {label}
    </span>
  );
}

export function Avatar({ name, size = "md" }: { name: string; size?: "sm" | "md" }) {
  const initials = name.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
  return (
    <span className={`inline-flex shrink-0 items-center justify-center rounded-full bg-zinc-700 font-semibold text-zinc-100 ring-2 ring-[#1f1f1f] ${size === "sm" ? "size-8 text-xs" : "size-11 text-sm"}`}>
      {initials}
    </span>
  );
}

const CARD_TONES = {
  dark: "bg-[#232323] text-zinc-100",
  green: "bg-[#d6e5c9] text-zinc-900",
  yellow: "bg-[#f4e9b0] text-zinc-900",
} as const;

export function Card({ title, tone = "dark", action, children, className = "" }: { title: string; tone?: keyof typeof CARD_TONES; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`flex min-w-0 flex-col rounded-3xl p-5 ${CARD_TONES[tone]} ${className}`}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </div>
      <div className="mt-4 flex flex-1 flex-col">{children}</div>
    </section>
  );
}

export function Pill({ href, active, children }: { href: string; active: boolean; children: ReactNode }) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={`rounded-full border px-4 py-1.5 text-sm ${active ? "border-white bg-white text-zinc-900" : "border-zinc-600 text-zinc-200 hover:border-zinc-400"}`}
    >
      {children}
    </Link>
  );
}

export function Header({ backendUp }: { backendUp: boolean }) {
  return (
    <header className="flex items-center justify-between gap-4">
      <Link href="/creators" className="flex items-center gap-2 text-lg font-semibold">
        <span className="inline-flex size-8 items-center justify-center rounded-full border border-zinc-500 text-sm">T</span>
        Tano
      </Link>
      <nav className="rounded-full bg-[#232323] p-1">
        <Link href="/creators" className="block rounded-full bg-white px-5 py-1.5 text-sm font-medium text-zinc-900">
          Creators
        </Link>
      </nav>
      <span className="flex items-center gap-2 rounded-full bg-[#232323] px-3 py-2 text-xs text-zinc-300 sm:px-4">
        <span className={`size-1.5 rounded-full ${backendUp ? "bg-emerald-400" : "bg-rose-400"}`} aria-hidden />
        <span className="sr-only sm:not-sr-only">Backend {backendUp ? "connected" : "unreachable"}</span>
      </span>
    </header>
  );
}

export type Bar = { label: string; value: number; display: string; detail?: string };

/**
 * One series, so one colour and no legend. Every bar carries its value, and the tooltip adds the
 * detail on hover or keyboard focus.
 */
export function Bars({ bars, tone = "dark", height = 150 }: { bars: Bar[]; tone?: "dark" | "light"; height?: number }) {
  const max = Math.max(1, ...bars.map((bar) => bar.value));
  const fill = tone === "dark" ? "bg-[#c9dcb9]" : "bg-[#2f3a28]";
  return (
    <div className="flex items-end justify-center gap-2" style={{ height: height + 44 }} role="list">
      {bars.map((bar) => (
        <div key={bar.label} className="group relative flex h-full max-w-32 flex-1 flex-col justify-end outline-none" tabIndex={0} role="listitem" aria-label={`${bar.label}: ${bar.display}`}>
          <span className="mb-1 text-center text-sm font-semibold tabular-nums">{bar.display}</span>
          <div className={`rounded-t ${fill}`} style={{ height: Math.max(2, (bar.value / max) * height) }} />
          <span className={`mt-1.5 truncate text-center text-xs ${tone === "dark" ? "text-zinc-400" : "text-zinc-700"}`}>{bar.label}</span>
          <span className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded-lg bg-zinc-950 px-2.5 py-1.5 text-xs text-white shadow-lg group-hover:block group-focus:block">
            <strong className="tabular-nums">{bar.display}</strong> {bar.label}
            {bar.detail ? <span className="block text-zinc-400">{bar.detail}</span> : null}
          </span>
        </div>
      ))}
    </div>
  );
}

const STAGE_DOT: Record<Stage, string> = {
  Prospect: "bg-zinc-400",
  Negotiating: "bg-amber-300",
  Agreed: "bg-sky-400",
  Live: "bg-emerald-400",
  Completed: "bg-emerald-600",
  Ambassador: "bg-fuchsia-400",
  Declined: "bg-zinc-500",
  Dormant: "bg-zinc-600",
  "Opted out": "bg-rose-400",
};

export function StageBadge({ stage }: { stage: Stage }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-zinc-800 px-2.5 py-0.5 text-xs font-medium text-zinc-100">
      <span className={`size-1.5 rounded-full ${STAGE_DOT[stage]}`} aria-hidden />
      {stage}
    </span>
  );
}

const ACTION_LABEL: Record<string, string> = {
  deadline_reminder: "Deadline reminder",
  post_live: "Thanks for posting",
  trending: "Trending post",
  tier_up: "Commission rise",
  follow_up: "Follow-up",
  close_out: "Close-out",
  rebook: "Invite back",
  ambassador_offer: "Ambassador offer",
};
export const actionLabel = (kind: string) => ACTION_LABEL[kind] ?? kind;

const when = (value: string) =>
  new Date(value).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });

/** One line per action: what, how, when and why. */
export function ActionRow({ action, who }: { action: ScheduledAction; who?: string }) {
  const done = action.status !== "pending" && action.status !== "running";
  const channel = action.channel === "call" ? "Call" : "Email";
  return (
    <li className="rounded-2xl bg-[#2c2c2c] p-3">
      <div className="flex items-center justify-between gap-2 text-xs text-zinc-400">
        <span>
          {who ? `${who} · ` : ""}
          {channel} · {done ? when(action.done_at ?? action.due_at) : `due ${when(action.due_at)}`}
        </span>
        {done && <span className={action.status === "done" ? "text-emerald-400" : action.status === "escalated" ? "text-rose-300" : "text-zinc-500"}>{action.status}</span>}
      </div>
      <p className="mt-1 text-sm font-medium">{actionLabel(action.kind)}</p>
      <p className="text-xs text-zinc-400">{action.reason}</p>
      {action.outcome && <p className="mt-0.5 text-xs text-zinc-500">{action.outcome}</p>}
    </li>
  );
}
