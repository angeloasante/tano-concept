import type { ModelChains } from "./router.js";
import type { VoiceCandidate } from "./stream.js";

export const MODELS = {
  gemini: "google/gemini-3.8-flash",
  deepseek: "deepseek/deepseek-v4.1-flash",
  claude: "anthropic/claude-sonnet-5.5",
  claudeFast: "anthropic/claude-haiku-5.5",
  gptNano: "openai/gpt-5-nano",
  gptGrader: "openai/gpt-5.6-terra",
} as const;

/**
 * One model ID can be served by dozens of hosts, and left alone OpenRouter may pick a cheap one that
 * performs worse. See docs/benchmarks/deepseek-hosts.md for the test behind this list. Hosts are
 * tried in this order and no others are used.
 */
export const MODEL_HOSTS: Record<string, string[]> = {
  [MODELS.deepseek]: ["fireworks", "baseten"],
};

/**
 * Calls take whichever of these speaks first, from the voice latency test. Gemini is the different
 * vendor in case a whole host is down. docs/evaluations/voice.md has the numbers.
 */
export const VOICE_CANDIDATES: VoiceCandidate[] = [
  { model: MODELS.deepseek, hosts: ["together"] },
  { model: MODELS.deepseek, hosts: ["fireworks"] },
  { model: "google/gemini-3.1-flash-lite" },
];

/** Replies try Gemini first. The judge runs on different vendors to the drafter's default. */
export const DEFAULT_CHAINS: ModelChains = {
  draft: [MODELS.gemini, MODELS.deepseek, MODELS.claude],
  judge: [MODELS.claudeFast, MODELS.gptNano],
};
