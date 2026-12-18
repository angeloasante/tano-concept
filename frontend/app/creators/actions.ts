"use server";

import { refresh } from "next/cache";
import { decideApproval, runAgentNow } from "@/lib/backend";

// There is no login on these pages yet, so they should only run locally or behind one.
export async function decide(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const decision = formData.get("decision") === "approve" ? "approve" : "decline";
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Bad approval id");
  await decideApproval(id, decision);
  refresh();
}

export async function runNow() {
  await runAgentNow();
  refresh();
}
