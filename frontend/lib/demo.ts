import type { Approval, Health, Lifecycle, Message, ScheduledAction } from "./backend";

const BACKEND_URL = process.env.BACKEND_URL ?? "http://127.0.0.1:4000";

export type DemoCampaign = {
  id: string;
  name: string;
  budget_gbp: string;
  reserved_gbp: string;
  open: boolean;
  posts_due_at: string | null;
  brief: { campaign: { name: string; product: string; deliverables: string; facts: string[] }; maxFeeGBP?: number } | null;
  rules: { tiers: { tier: number; commissionPct: number; fromSales: number }[] };
  created_at: string;
};

export type DemoCreator = {
  id: string;
  name: string;
  handle: string;
  email: string;
  conversation_id: string;
  campaign: string;
  facts: { sales: number; dealsCompleted: number; dealsAgreed: number };
  health: Health;
  lifecycle: Lifecycle | null;
};

export type DemoEscalation = { id: string; reason: string; status: "open" | "resolved"; created_at: string; creator_id: string; name: string };

export type DemoState = {
  campaigns: DemoCampaign[];
  creators: DemoCreator[];
  approvals: Approval[];
  escalations: DemoEscalation[];
  limits: { spentTodayUsd: number; dailyBudgetUsd: number; callsToday: number; maxCallsPerDay: number };
};

export type DemoDeal = { id: string; campaign_name: string; status: string; fee_gbp: string; commission_pct: string | null; sales: number | null; post_url: string | null; discount_code: string | null };
export type DemoCall = { id: string; status: string; ended_reason: string | null; transcript: { role: string; text: string }[] | null; purpose: { opening: string } | null; created_at: string };

export type DemoCreatorCard = {
  id: string;
  name: string;
  handle: string;
  email: string;
  brand: string;
  summary: { notes: string[]; creator_claims: string[]; open_questions: string[] } | null;
  messages: Message[];
  lifecycle: Lifecycle | null;
  conversation: { id: string; campaign: string } | null;
  deals: DemoDeal[];
  calls: DemoCall[];
  agentWriting: boolean;
  health: Health;
};

export type DemoEvent = { id: string; at: string; type: string; data: Record<string, unknown>; creator: string | null };

/** The demo routes need no key: the backend only lets them reach demo rows. */
async function get<T>(path: string): Promise<T | null> {
  const res = await fetch(`${BACKEND_URL}${path}`, { signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Backend returned ${res.status} for ${path}`);
  return res.json() as Promise<T>;
}

/** Returns the backend's own error message, so the page can show it. */
export async function demoPost(path: string, body: object, visitor: string): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const res = await fetch(`${BACKEND_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": visitor },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  return res.ok ? { ok: true, data } : { ok: false, error: data.error ?? `Something went wrong (${res.status})` };
}

export const demoState = async () => (await get<DemoState>("/demo/state")) as DemoState;
export const demoCreator = (id: string) => get<DemoCreatorCard>(`/demo/creators/${encodeURIComponent(id)}`);
export const demoLog = async () => (await get<{ events: DemoEvent[] }>("/demo/log"))?.events ?? [];
export type { ScheduledAction };
