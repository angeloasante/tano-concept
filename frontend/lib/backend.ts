const BACKEND_URL = process.env.BACKEND_URL ?? "http://127.0.0.1:4000";

export async function isBackendUp(): Promise<boolean> {
  try {
    const res = await fetch(`${BACKEND_URL}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export type Health = { label: "New" | "Strong" | "Steady" | "At risk"; reasons: string[] };

export type Facts = {
  dealsAgreed: number;
  dealsCompleted: number;
  dealsDeclined: number;
  posts: number;
  sales: number;
  paidGBP: number;
  calls: number;
  messagesFromCreator: number;
  openProblems: number;
  averageReplyHours: number | null;
  lastContact: string | null;
};

export type CreatorRow = { id: string; brand: string; handle: string; name: string; email: string; facts: Facts; health: Health };

export type Deal = {
  id: string;
  campaign_name: string;
  status: "offered" | "agreed" | "declined" | "completed";
  fee_gbp: string;
  commission_pct: string | null;
  posts: number | null;
  sales: number | null;
  paid_gbp: string | null;
  source: "agent" | "imported" | "operator" | "seeded";
};

export type Message = { id: string; direction: "creator" | "agent"; source: string; body: string; at: string; campaign: string };

export type Stage = "Prospect" | "Negotiating" | "Agreed" | "Live" | "Completed" | "Ambassador" | "Declined" | "Dormant" | "Opted out";

export type ScheduledAction = {
  id: string;
  kind: string;
  channel: "email" | "call" | "none";
  status: "pending" | "running" | "done" | "cancelled" | "escalated" | "failed";
  reason: string;
  outcome: string | null;
  due_at: string;
  done_at: string | null;
};

export type Approval = {
  id: string;
  kind: string;
  status: "pending" | "approved" | "declined";
  proposal: { deals: number; sales: number; retainerGBP: number; postsPerMonth: number; commissionPct: number };
  created_at: string;
  creator_id?: string;
  name?: string;
  handle?: string;
  brand?: string;
  decided_by?: string | null;
};

export type Lifecycle = {
  stage: Stage;
  tier: { tier: number; commissionPct: number | null; nextAtSales: number | null; nextCommissionPct: number | null };
  sales: number;
  contact: { phone: string | null; callConsentAt: string | null; optedOutAt: string | null };
  upcoming: ScheduledAction[];
  history: ScheduledAction[];
  approvals: Approval[];
};

export type CreatorCard = Omit<CreatorRow, "facts"> & {
  lifecycle: Lifecycle | null;
  facts: Facts;
  summary: { notes: string[]; creator_claims: string[]; open_questions: string[] } | null;
  summary_at: string | null;
  deals: Deal[];
  messages: Message[];
};

/** The key stays on the server: these calls only ever run in server components. */
async function backendGet<T>(path: string): Promise<T | null> {
  const res = await fetch(`${BACKEND_URL}${path}`, {
    headers: { Authorization: `Bearer ${process.env.API_KEY ?? ""}` },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Backend returned ${res.status} for ${path}`);
  return res.json() as Promise<T>;
}

export const listCreators = async () => (await backendGet<{ creators: CreatorRow[] }>("/creators"))?.creators ?? [];
export const getCreator = (id: string) => backendGet<CreatorCard>(`/creators/${encodeURIComponent(id)}`);

async function backendPost<T>(path: string, body: object): Promise<T> {
  const res = await fetch(`${BACKEND_URL}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.API_KEY ?? ""}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Backend returned ${res.status} for ${path}`);
  return res.json() as Promise<T>;
}

export const listApprovals = async () => (await backendGet<{ approvals: Approval[] }>("/approvals"))?.approvals ?? [];
export const decideApproval = (id: string, decision: "approve" | "decline") => backendPost(`/approvals/${encodeURIComponent(id)}`, { decision, by: "Operator" });
export const runAgentNow = () => backendPost<{ scheduled: number; ran: number }>("/lifecycle/run", {});
