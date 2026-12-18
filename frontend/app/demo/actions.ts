"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { demoPost } from "@/lib/demo";

/** The visitor's address, passed on so the backend's rate limits apply per person, not to this server. */
async function visitor(): Promise<string> {
  const list = await headers();
  return list.get("x-forwarded-for")?.split(",")[0]?.trim() || list.get("x-real-ip") || "unknown";
}

/** Only ever back to a demo page, so a form can't be used to send someone elsewhere. */
function back(formData: FormData): string {
  const to = String(formData.get("back") ?? "/demo");
  return to.startsWith("/demo") ? to.split("?")[0] as string : "/demo";
}

async function send(formData: FormData, path: string, body: object, success: string): Promise<never> {
  const result = await demoPost(path, body, await visitor());
  const to = back(formData);
  const created = result.ok ? (result.data as { creatorId?: string }).creatorId : undefined;
  if (result.ok && created && formData.get("open") === "creator") redirect(`/demo/creator/${created}?ok=${encodeURIComponent(success)}`);
  redirect(`${to}?${result.ok ? "ok" : "error"}=${encodeURIComponent(result.ok ? success : result.error)}`);
}

const text = (formData: FormData, key: string) => String(formData.get(key) ?? "").trim();
const number = (formData: FormData, key: string) => Number(formData.get(key));
const id = (formData: FormData, key = "id") => {
  const value = text(formData, key);
  if (!/^[0-9a-f-]{36}$/.test(value)) throw new Error("Bad id");
  return value;
};

export async function createCampaign(formData: FormData) {
  await send(formData, "/demo/campaigns", {
    name: text(formData, "name"),
    product: text(formData, "product"),
    deliverables: text(formData, "deliverables"),
    facts: text(formData, "facts").split("\n").map((line) => line.trim()).filter(Boolean),
    budgetGBP: number(formData, "budgetGBP"),
    maxFeeGBP: number(formData, "maxFeeGBP"),
    postsDueInDays: number(formData, "postsDueInDays"),
    tier1Pct: number(formData, "tier1Pct"),
    tier2Pct: number(formData, "tier2Pct"),
    tier2FromSales: number(formData, "tier2FromSales"),
    open: formData.get("open") === "on",
  }, "Campaign created");
}

export async function createCreator(formData: FormData) {
  const email = text(formData, "email");
  await send(formData, "/demo/creators", { campaignId: id(formData, "campaignId"), name: text(formData, "name"), handle: text(formData, "handle"), ...(email ? { email } : {}) }, "You're in. Write to Charlie as this creator.");
}

export async function sendMessage(formData: FormData) {
  await send(formData, `/demo/conversations/${id(formData)}/messages`, { body: text(formData, "body") }, "Sent. Charlie is writing back");
}

export async function postContent(formData: FormData) {
  await send(formData, `/demo/deals/${id(formData)}/post`, {}, "Posted. The post is live");
}

export async function addSales(formData: FormData) {
  await send(formData, `/demo/deals/${id(formData)}/sales`, { add: number(formData, "add") }, "Sales added");
}

export async function completeDeal(formData: FormData) {
  await send(formData, `/demo/deals/${id(formData)}/complete`, {}, "Campaign marked complete");
}

export async function setContact(formData: FormData) {
  const phone = text(formData, "phone").replace(/[\s()-]/g, "");
  const consent = formData.get("consent") === "on";
  const stop = formData.get("optedOut");
  await send(formData, `/demo/creators/${id(formData)}/contact`, {
    ...(phone ? { phone } : {}),
    ...(stop === "on" ? { optedOut: true } : { callConsent: consent }),
  }, stop === "on" ? "Opted out. The agent will only answer if you write" : consent ? "Saved. Charlie may ring this number" : "Saved. No calls");
}

export async function skipDays(formData: FormData) {
  await send(formData, "/demo/skip", { days: number(formData, "days") }, `Skipped ${number(formData, "days")} days`);
}

export async function runAgent(formData: FormData) {
  await send(formData, "/demo/run", {}, "The agent checked everyone and did what was due");
}

export async function decide(formData: FormData) {
  await send(formData, `/demo/approvals/${id(formData)}`, { decision: formData.get("decision") === "approve" ? "approve" : "decline" }, "Decision saved");
}

export async function resolve(formData: FormData) {
  await send(formData, `/demo/escalations/${id(formData)}/resolve`, {}, "Marked resolved");
}

export async function resetDemo(formData: FormData) {
  await send(formData, "/demo/reset", {}, "The demo is back to its starting point");
}
