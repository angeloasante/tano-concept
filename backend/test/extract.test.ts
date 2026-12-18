import { describe, expect, it } from "vitest";
import { extractDates, extractMetricClaims, extractMoney, extractPercents, extractPostCount } from "../guardrails/extract.js";

const amounts = (text: string) => extractMoney(text).map((m) => m.amount);

describe("extractMoney", () => {
  it("reads symbols, thousands separators and k", () => {
    expect(amounts("£800, £1,200 and £1.5k or $700 and €650")).toEqual([800, 1200, 1500, 700, 650]);
  });
  it("reads suffixes and words", () => {
    expect(amounts("300 pounds or 2k GBP")).toEqual([300, 2000]);
    expect(amounts("six hundred pounds")).toEqual([600]);
    expect(amounts("two hundred and fifty")).toEqual([250]);
  });
  it("flags per-post pricing", () => {
    expect(extractMoney("£300 per reel")[0]?.perPost).toBe(true);
    expect(extractMoney("£300 each")[0]?.perPost).toBe(true);
    expect(extractMoney("£300 for the campaign")[0]?.perPost).toBe(false);
    expect(extractMoney("£300 a reel")[0]?.perPost).toBe(true);
    expect(extractMoney("£300 as agreed")[0]?.perPost).toBe(false);
    expect(extractMoney("£300 and a bundle")[0]?.perPost).toBe(false);
  });
  it("ignores plain numbers that are not money", () => {
    expect(amounts("2 reels by 12 December for 41 sales")).toEqual([]);
  });
});

describe("other extractors", () => {
  it("reads percentages", () => {
    expect(extractPercents("15% or 12.5 percent")).toEqual([15, 12.5]);
  });
  it("reads post counts", () => {
    expect(extractPostCount("for 2 reels")).toBe(2);
    expect(extractPostCount("two Instagram reels")).toBe(2);
    expect(extractPostCount("for the deal")).toBeNull();
    expect(extractPostCount("£300 per reel, 2 reels")).toBe(2);
    expect(extractPostCount("£300 per reel")).toBeNull();
  });
  it("reads metric claims", () => {
    expect(extractMetricClaims("drove 1,041 sales")[0]?.value).toBe(1041);
  });
  it("reads dates and durations", () => {
    expect(extractDates("by Friday, 12 December or within 3 working days")).toEqual(["friday", "12 december", "within 3 working days"]);
  });
});
