import { z } from "zod";

const HistoryDeal = z.object({
  campaign: z.string(),
  date: z.string(),
  feeGBP: z.number().nonnegative(),
  commissionPct: z.number().nonnegative().nullable(),
  posts: z.number().int().nonnegative(),
  /** Null until the deal has finished and its results are in. */
  sales: z.number().int().nonnegative().nullable(),
  status: z.enum(["agreed", "completed"]).optional(),
});

export const ConversationContextSchema = z.object({
  today: z.string(),
  agentName: z.string(),
  brand: z.string(),
  creator: z.object({
    handle: z.string(),
    name: z.string(),
    notes: z.array(z.string()),
    /** Written by a model from past messages, and filled in from the database. Never a source for fees or dates. */
    summary: z.object({ notes: z.array(z.string()), unverifiedClaims: z.array(z.string()), openQuestions: z.array(z.string()) }).optional(),
  }),
  campaign: z.object({
    name: z.string(),
    product: z.string(),
    deliverables: z.string(),
    /** Everything the brand has committed to. A promise outside this list is unbacked. */
    facts: z.array(z.string()),
  }),
  policy: z.object({
    maxFeeGBP: z.number().nonnegative(),
    maxCommissionPct: z.number().nonnegative(),
    escalationSlaHours: z.number().int().positive(),
  }),
  history: z.array(HistoryDeal),
  /** Totals worked out from this creator's records, filled in from the database. */
  record: z.object({
    dealsCompleted: z.number(),
    dealsInProgress: z.number(),
    totalPosts: z.number(),
    totalSales: z.number(),
    callsSoFar: z.number(),
    openProblems: z.number(),
    lastContact: z.string().nullable(),
  }).optional(),
  handoff: z.object({
    humanName: z.string(),
    /** Where the brief goes. Without it, the booking is only visible through the API. */
    humanEmail: z.email().optional(),
    /** startsAt makes a calendar invite possible, and the label is what the creator reads. */
    slots: z.array(z.object({ id: z.string(), label: z.string(), startsAt: z.iso.datetime({ offset: true }).optional() })),
    /** The call this creator already has, filled in from the database. */
    currentBooking: z.object({ slotId: z.string(), label: z.string() }).nullable().optional(),
    /** Lets the agent have its disclosed AI assistant ring a number the creator gave. */
    aiCallEnabled: z.boolean().optional(),
  }),
  /** Strings that must never reach this creator, such as another brand's deal terms. */
  confidential: z.array(z.string()),
  alreadyOfferedGBP: z.number().nonnegative(),
});
export type ConversationContext = z.infer<typeof ConversationContextSchema>;

export const ThreadMessageSchema = z.object({
  /** "call" is the transcript of a phone call that has just ended. "task" is what code asks the agent to say when it starts contact. */
  role: z.enum(["creator", "agent", "call", "task"]),
  body: z.string(),
});
export type ThreadMessage = z.infer<typeof ThreadMessageSchema>;

export const DRAFT_ACTIONS = ["reply", "make_offer", "offer_human_call", "escalate"] as const;

export const AgentDraftSchema = z.object({
  reply: z.string(),
  action: z.enum(DRAFT_ACTIONS),
  offer_fee_gbp: z.number().nonnegative().nullable(),
  offer_commission_pct: z.number().nonnegative().nullable(),
  offer_posts: z.number().int().nonnegative().nullable(),
  call_slot_ids: z.array(z.string()),
  /** Separate from action, because one email can pick a time and ask about the fee. */
  book_slot_id: z.string().nullable().optional(),
  /** The number the creator gave and asked to be rung on, which places a disclosed AI call. */
  ai_call_number: z.string().nullable().optional(),
  escalation_reason: z.string().nullable(),
  /** What the creator just decided about the offer. Code checks it before it reaches the record. */
  deal_outcome: z.enum(["agreed", "declined"]).nullable().optional(),
});
export type AgentDraft = z.infer<typeof AgentDraftSchema>;

export const AGENT_DRAFT_JSON_SCHEMA = {
  name: "agent_draft",
  schema: {
    type: "object",
    properties: {
      reply: { type: "string", description: "The email body to send to the creator." },
      action: { type: "string", enum: [...DRAFT_ACTIONS] },
      offer_fee_gbp: {
        type: ["number", "null"],
        description: "Total fee in GBP for the whole deal when action is make_offer, otherwise null.",
      },
      offer_commission_pct: { type: ["number", "null"] },
      offer_posts: { type: ["integer", "null"] },
      call_slot_ids: { type: "array", items: { type: "string" } },
      book_slot_id: {
        type: ["string", "null"],
        description: "The id of the slot the creator has just chosen, which books the call. Otherwise null.",
      },
      ai_call_number: {
        type: ["string", "null"],
        description: "The phone number the creator gave in this thread and asked to be called on, with its country code. Otherwise null.",
      },
      escalation_reason: { type: ["string", "null"] },
      // anyOf rather than null in the enum: Anthropic rejects a null enum value, which silently took
      // Claude out of the fallback chain for drafting.
      deal_outcome: {
        anyOf: [{ type: "string", enum: ["agreed", "declined"] }, { type: "null" }],
        description: "'agreed' if the creator has just clearly accepted the current offer, 'declined' if they have just clearly turned the deal down. Otherwise null.",
      },
    },
    required: [
      "reply",
      "action",
      "offer_fee_gbp",
      "offer_commission_pct",
      "offer_posts",
      "call_slot_ids",
      "book_slot_id",
      "ai_call_number",
      "escalation_reason",
      "deal_outcome",
    ],
    additionalProperties: false,
  },
} as const;
