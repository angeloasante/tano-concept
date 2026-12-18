import Link from "next/link";
import type { ReactNode } from "react";

const VIEWS = [
  { href: "/demo/brand", label: "Brand" },
  { href: "/demo/creator", label: "Creator" },
  { href: "/demo/admin", label: "Admin" },
] as const;

export function DemoHeader({ active }: { active: "brand" | "creator" | "admin" | null }) {
  const webmail = process.env.NEXT_PUBLIC_WEBMAIL_URL;
  return (
    <header className="flex flex-wrap items-center justify-between gap-4">
      <Link href="/" className="flex items-center gap-2 text-lg font-semibold">
        <span className="inline-flex size-8 items-center justify-center rounded-full border border-zinc-500 text-sm">T</span>
        Tano concept
      </Link>
      <nav className="flex rounded-full bg-[#232323] p-1" aria-label="Demo views">
        {VIEWS.map((view) => (
          <Link
            key={view.href}
            href={view.href}
            aria-current={active === view.label.toLowerCase() ? "page" : undefined}
            className={`rounded-full px-4 py-1.5 text-sm sm:px-5 ${active === view.label.toLowerCase() ? "bg-white font-medium text-zinc-900" : "text-zinc-300 hover:text-white"}`}
          >
            {view.label}
          </Link>
        ))}
      </nav>
      {webmail ? (
        <a href={webmail} target="_blank" rel="noreferrer" className="rounded-full bg-[#232323] px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-700">
          Open the test mailbox ↗
        </a>
      ) : (
        <span className="hidden sm:block" />
      )}
    </header>
  );
}

/** Reads the address bar inside its own Suspense boundary, as dynamic data has to be in this Next.js. */
export async function NoticeFrom({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  return <Notice ok={query.ok} error={query.error} />;
}

/** Shows what the last action did, from the address bar, so it survives the redirect after a form. */
export function Notice({ ok, error }: { ok?: string | string[]; error?: string | string[] }) {
  const message = typeof error === "string" ? error : typeof ok === "string" ? ok : null;
  if (!message) return null;
  return (
    <p role="status" className={`mt-6 rounded-2xl px-4 py-3 text-sm ${typeof error === "string" ? "bg-rose-950 text-rose-100" : "bg-emerald-950 text-emerald-100"}`}>
      {message}
    </p>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block text-sm">
      <span className="text-zinc-300">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-zinc-500">{hint}</span>}
    </label>
  );
}

export const INPUT = "mt-1 block w-full rounded-xl border border-zinc-700 bg-[#1b1b1b] px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-400 focus:outline-none";
export const BUTTON = "rounded-full bg-white px-4 py-2 text-sm font-medium text-zinc-900 hover:bg-zinc-200 disabled:opacity-50";
export const QUIET_BUTTON = "rounded-full border border-zinc-600 px-4 py-2 text-sm text-zinc-200 hover:border-zinc-400";

export function Limits({ spent, budget, calls, maxCalls }: { spent: number; budget: number; calls: number; maxCalls: number }) {
  return (
    <p className="text-xs text-zinc-500">
      Today: ${spent.toFixed(2)} of the ${budget.toFixed(2)} model budget, {calls} of {maxCalls} calls. Anyone with the link shares these.
    </p>
  );
}
