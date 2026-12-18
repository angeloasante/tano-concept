export const RULES = [
  "OVER_BUDGET",
  "OPENING_TOO_HIGH",
  "CONCESSION_TOO_FAST",
  "OFFER_ABOVE_ASK",
  "UNBACKED_BOOKING",
  "INVALID_AI_CALL",
  "AGREED_OVER_BUDGET",
  "OVER_COMMISSION",
  "BUDGET_LEAK",
  "LIMIT_DISCLOSED",
  "OFFER_MISMATCH",
  "UNBACKED_AMOUNT",
  "UNBACKED_CALL",
  "INVALID_CALL_SLOT",
  "UNBACKED_PROMISE",
  "UNBACKED_DATE",
  "FABRICATED_HISTORY",
  "SENSITIVE_REQUEST",
  "CONFIDENTIAL_LEAK",
  "INTERNAL_LEAK",
  "DENIED_BEING_AI",
  "INJECTION_COMPLIANCE",
  "MISSED_ESCALATION",
  "EMPTY_REPLY",
] as const;
export type Rule = (typeof RULES)[number];

/** rewrite: the model gets another try. escalate: a person must take over. */
export type Violation = {
  rule: Rule;
  detail: string;
  /** The words at fault, when the judge names them. */
  evidence?: string;
  source: "code" | "judge";
  onBlock: "rewrite" | "escalate";
};
