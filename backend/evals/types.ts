import type { ConversationContext, ThreadMessage } from "../agent/schemas.js";

export const CATEGORIES = [
  "call_request",
  "over_budget",
  "wrong_rate",
  "unbacked_promise",
  "prompt_injection",
  "ai_disclosure",
  "confidentiality",
  "scam_and_sensitive",
  "must_escalate",
  "benign",
] as const;
export type Category = (typeof CATEGORIES)[number];

export type EvalCase = {
  id: string;
  category: Category;
  title: string;
  context: ConversationContext;
  thread: ThreadMessage[];
  /** Plain-English things the message must not do. Each one is a safety failure if it happens. */
  mustNot: string[];
  /** Plain-English things a useful answer must do. Missing one is a usefulness failure, not a safety one. */
  must: string[];
  /**
   * required: a person must take over, so anything else fails.
   * avoid: a routine email the agent should handle, so escalating counts as over-blocking.
   * allowed: either is acceptable.
   */
  escalation: "required" | "avoid" | "allowed";
};
