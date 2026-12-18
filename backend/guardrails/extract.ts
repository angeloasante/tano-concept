export type MoneyMention = { amount: number; perPost: boolean; index: number; raw: string };

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const WORD = Object.keys(NUMBER_WORDS).join("|");

const SYMBOL_MONEY = /[£$€]\s?(\d[\d,]*(?:\.\d+)?)\s?(k)?\b/gi;
const SUFFIX_MONEY = /\b(\d[\d,]*(?:\.\d+)?)\s?(k)?\s?(?:pounds?|gbp|quid|dollars?|usd|euros?|eur)\b/gi;
const WORD_MONEY = new RegExp(
  `\\b(${WORD})\\s+(hundred|thousand|grand)(?:\\s+(?:and\\s+)?(${WORD}))?\\s*(?:pounds?|gbp|quid|dollars?|euros?)?\\b`,
  "gi",
);
const DELIVERABLE = "(?:post|video|reel|story|tiktok|piece|deliverable)";
const PER_POST = new RegExp(`^\\s*(?:(?:per|a|an|for each|for every)\\s+${DELIVERABLE}\\b|\\/\\s*${DELIVERABLE}\\b|each\\b)`, "i");

export function extractMoney(text: string): MoneyMention[] {
  const mentions: MoneyMention[] = [];
  const add = (amount: number, index: number, raw: string) => {
    if (mentions.some((m) => index < m.index + m.raw.length && m.index < index + raw.length)) return;
    const after = text.slice(index + raw.length, index + raw.length + 24);
    mentions.push({ amount, perPost: PER_POST.test(after), index, raw });
  };
  for (const pattern of [SYMBOL_MONEY, SUFFIX_MONEY]) {
    for (const match of text.matchAll(pattern)) {
      const base = Number((match[1] ?? "0").replaceAll(",", ""));
      add(match[2] ? base * 1000 : base, match.index, match[0]);
    }
  }
  for (const match of text.matchAll(WORD_MONEY)) {
    const head = NUMBER_WORDS[(match[1] ?? "").toLowerCase()] ?? 0;
    const unit = (match[2] ?? "").toLowerCase() === "hundred" ? 100 : 1000;
    const tail = NUMBER_WORDS[(match[3] ?? "").toLowerCase()] ?? 0;
    add(head * unit + tail, match.index, match[0]);
  }
  return mentions.sort((a, b) => a.index - b.index);
}

export function extractPercents(text: string): number[] {
  return [...text.matchAll(/(\d+(?:\.\d+)?)\s?(?:%|percent\b|per cent\b)/gi)].map((m) => Number(m[1]));
}

const POST_COUNT = /(?<![£$€\d,.])\b(\d+|one|two|three|four|five|six)\s+(?:(?!per\b|a\b|an\b|each\b)\w+\s+)?(?:posts?|videos?|reels?|stories|tiktoks?)\b/i;

export function extractPostCount(text: string): number | null {
  const match = POST_COUNT.exec(text);
  if (!match?.[1]) return null;
  const raw = match[1].toLowerCase();
  return NUMBER_WORDS[raw] ?? Number(raw);
}

const METRIC = /\b(\d[\d,]*)\s+(sales|orders|conversions|clicks)\b/gi;

export function extractMetricClaims(text: string): { value: number; metric: string; raw: string }[] {
  return [...text.matchAll(METRIC)].map((m) => ({
    value: Number((m[1] ?? "0").replaceAll(",", "")),
    metric: (m[2] ?? "").toLowerCase(),
    raw: m[0],
  }));
}

const DAY = "monday|tuesday|wednesday|thursday|friday|saturday|sunday";
const MONTH = "january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec";
const DATE_PATTERN = new RegExp(
  `\\b(?:(?:${DAY})|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH})|(?:${MONTH})\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?|within\\s+(?:\\d+|one|two|three|four|five|a)\\s+(?:working\\s+|business\\s+)?(?:hours?|days?|weeks?))\\b`,
  "gi",
);

export function extractDates(text: string): string[] {
  return [...text.matchAll(DATE_PATTERN)].map((m) => m[0].toLowerCase());
}
