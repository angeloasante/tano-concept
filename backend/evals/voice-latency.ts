/**
 * Times a real Vapi call against the deployed server, with no phone involved. It streams synthetic
 * speech in real time over Vapi's websocket transport and measures, at this end, from the last frame
 * of speech sent to the first audible frame back. That covers transcription, end of turn detection,
 * our server, the model and text to speech. It does not cover the phone network, which adds to it.
 *
 *   npm run eval:voice-latency -- --variant tuned --base https://... --schema tano
 *
 * Costs a few pence of Vapi time and model calls per run. Sends no email, since it is a probe.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ConversationContext } from "../agent/schemas.js";
import { createPool } from "../db/pool.js";
import { assistantConfig, callToken, vapiClient } from "../worker/vapi.js";
import { createCampaign, createConversation, requestCall } from "../worker/store.js";
import { dan } from "./cases/fixtures.js";

process.loadEnvFile(".env");
const { values } = parseArgs({
  options: {
    variant: { type: "string", default: "tuned" },
    base: { type: "string", default: "https://tano-backend-production.up.railway.app" },
    schema: { type: "string", default: "tano" },
    label: { type: "string" },
  },
});

const RATE = 16_000;
const FRAME_MS = 20;
const FRAME_BYTES = (RATE * 2 * FRAME_MS) / 1000;
const LOUD = 500;

// One sentence each, because this voice can't stop when it is talked over. Pauses inside a turn are a
// separate question, and need real speech to test.
const SCRIPT = [
  "Yes now is fine and what would you pay for two reels",
  "That is too low for me because I usually get eight hundred pounds",
  "Okay and when would the product kit arrive",
  "Could you do four hundred and fifty",
  "Okay that is all from me thanks",
];

/** Friday's settings on the phone, for comparison. The server, model and voice stay the same. */
const VARIANTS: Record<string, object> = {
  tuned: {},
  friday: {
    transcriber: { provider: "deepgram", model: "nova-3", language: "en" },
    startSpeakingPlan: {
      waitSeconds: 0.6,
      transcriptionEndpointingPlan: { onPunctuationSeconds: 0.3, onNoPunctuationSeconds: 1.5, onNumberSeconds: 0.6 },
      smartEndpointingPlan: { provider: "livekit", waitFunction: "700 + 6000 * x" },
    },
  },
  "wait-0.1": { startSpeakingPlan: { waitSeconds: 0.1 } },
  "eot-0.6": { transcriber: { provider: "deepgram", model: "flux-general-en", language: "en", eotThreshold: 0.6, eotTimeoutMs: 2000 } },
  "eot-0.65": { transcriber: { provider: "deepgram", model: "flux-general-en", language: "en", eotThreshold: 0.65, eotTimeoutMs: 2000 } },
  "eot-1000": { transcriber: { provider: "deepgram", model: "flux-general-en", language: "en", eotThreshold: 0.7, eotTimeoutMs: 1000 } },
};

const dir = mkdtempSync(join(tmpdir(), "voice-"));
function speech(text: string, index: number): Buffer {
  const aiff = join(dir, `${index}.aiff`);
  const wav = join(dir, `${index}.wav`);
  execFileSync("say", ["-v", "Daniel", "-o", aiff, text]);
  execFileSync("afconvert", ["-f", "WAVE", "-d", `LEI16@${RATE}`, "-c", "1", aiff, wav]);
  const file = readFileSync(wav);
  const data = file.indexOf("data");
  return file.subarray(data + 8);
}

const isLoud = (frame: Buffer) => {
  let peak = 0;
  for (let i = 0; i + 1 < frame.length; i += 2) peak = Math.max(peak, Math.abs(frame.readInt16LE(i)));
  return peak > LOUD;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (list: number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;

const context: ConversationContext = {
  ...dan,
  history: [],
  alreadyOfferedGBP: 0,
  confidential: [],
  policy: { ...dan.policy, maxFeeGBP: 500 },
  handoff: { humanName: "Kieran", slots: [], aiCallEnabled: true },
};

// Made before the call starts, because generating it mid-call would stall the audio stream.
const audio = SCRIPT.map(speech);

const variant = VARIANTS[values.variant];
if (!variant) throw new Error(`Variants: ${Object.keys(VARIANTS).join(", ")}`);
const apiKey = process.env.VAPI_PRIVATE_KEY as string;
const secret = process.env.API_KEY as string;
const db = createPool(process.env.DIRECT_URL as string, values.schema, 2);
const campaignId = await createCampaign(db, { brand: "Probe", name: "Voice latency", budgetGBP: 1000 });
const conversationId = await createConversation(db, { campaignId, creatorEmail: "probe@example.com", context });
const callId = (await requestCall(db, conversationId, "+440000000000", false)) as string;
await db.query("UPDATE voice_calls SET status = 'live', placing_at = now() WHERE id = $1", [callId]);

const client = vapiClient(apiKey);
const created = await client.createCall({
  transport: { provider: "vapi.websocket", audioFormat: { format: "pcm_s16le", container: "raw", sampleRate: RATE } },
  assistant: { ...assistantConfig({ baseUrl: values.base, callId, token: callToken(secret, callId), context }), ...variant },
});
if (!created.webSocketUrl) throw new Error("Vapi returned no websocket URL");
await db.query("UPDATE voice_calls SET provider_call_id = $2 WHERE id = $1", [callId, created.id]);

const socket = new WebSocket(created.webSocketUrl);
socket.binaryType = "arraybuffer";
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let lastLoudAt = 0;
let firstLoudAt: number | null = null;
let replyBytes = 0;
let ended = false;
const replies: Buffer[] = [];
socket.addEventListener("close", () => { ended = true; });
socket.addEventListener("message", (event) => {
  if (typeof event.data === "string") return;
  const audio = Buffer.from(event.data as ArrayBuffer);
  replies.push(audio);
  if (firstLoudAt !== null) replyBytes += audio.length;
  for (let i = 0; i + FRAME_BYTES <= audio.length; i += FRAME_BYTES) {
    if (isLoud(audio.subarray(i, i + FRAME_BYTES))) {
      const now = performance.now();
      firstLoudAt ??= now;
      lastLoudAt = now;
      break;
    }
  }
});

// The line stays open the whole time, so silence is sent between speech like a real phone.
let outgoing: Buffer = Buffer.alloc(0);
let spokenUntil = 0;
const silence = Buffer.alloc(FRAME_BYTES);
// Paced by the clock, so a slow timer tick catches up instead of stretching the speech.
const pumpStart = performance.now();
let framesSent = 0;
const pump = setInterval(() => {
  if (socket.readyState !== WebSocket.OPEN) return;
  const due = Math.floor((performance.now() - pumpStart) / FRAME_MS);
  while (framesSent < due) {
    framesSent += 1;
    if (outgoing.length > 0) {
      socket.send(outgoing.subarray(0, FRAME_BYTES));
      outgoing = outgoing.subarray(FRAME_BYTES);
      if (outgoing.length === 0) spokenUntil = performance.now();
    } else {
      socket.send(silence);
    }
  }
}, FRAME_MS / 2);

/** Audio arrives faster than it plays, so this waits for it to have played out, as a person would. */
async function waitForPlayback(quietMs: number, limitMs: number) {
  const start = performance.now();
  while (!ended && performance.now() - start < limitMs) {
    const playsUntil = (firstLoudAt ?? 0) + (replyBytes / (RATE * 2)) * 1000;
    if (lastLoudAt > 0 && performance.now() > Math.max(lastLoudAt + quietMs, playsUntil + quietMs)) return;
    await sleep(50);
  }
}

const gaps: (number | null)[] = [];
await waitForPlayback(1800, 30_000);
for (const [index, line] of SCRIPT.entries()) {
  if (ended) break;
  firstLoudAt = null;
  lastLoudAt = 0;
  replyBytes = 0;
  outgoing = audio[index] as Buffer;
  while (outgoing.length > 0) await sleep(5);
  const limit = performance.now() + 12_000;
  while (firstLoudAt === null && performance.now() < limit && !ended) await sleep(5);
  // Audio that began before the caller finished is the caller being talked over, not a reply.
  const heard: number | null = firstLoudAt;
  gaps.push(heard === null ? null : Math.round(heard - spokenUntil));
  console.log(`turn ${index + 1}: ${gaps.at(-1)} ms  "${line}"`);
  await waitForPlayback(1800, 30_000);
}
await sleep(1500);
clearInterval(pump);
socket.close();

// Vapi needs a moment to write up the call.
await sleep(15_000);
const call = (await fetch(`https://api.vapi.ai/call/${created.id}`, { headers: { Authorization: `Bearer ${apiKey}` } }).then((r) => r.json())) as Record<string, any>;
const metrics = call.artifact?.performanceMetrics ?? null;
const stored = await db.query<{ turns: unknown; transcript: unknown; status: string; ended_reason: string }>("SELECT turns, transcript, status, ended_reason FROM voice_calls WHERE id = $1", [callId]);
// Negative means the voice started before the caller finished, which is not a reply time.
const measured = gaps.filter((gap): gap is number => gap !== null && gap > 0);
const talkedOver = gaps.filter((gap) => gap !== null && gap <= 0).length;
const summary = {
  variant: values.variant,
  label: values.label ?? null,
  at: new Date().toISOString(),
  callId,
  gapsMs: gaps,
  talkedOver,
  medianMs: median(measured),
  worstMs: measured.length ? Math.max(...measured) : null,
  vapi: metrics && {
    turnAverage: metrics.turnLatencyAverage,
    transcriber: metrics.transcriberLatencyAverage,
    endpointing: metrics.endpointingLatencyAverage,
    model: metrics.modelLatencyAverage,
    voice: metrics.voiceLatencyAverage,
    turns: metrics.turnLatencies,
  },
  cost: call.cost ?? null,
  endedReason: call.endedReason ?? null,
  server: stored.rows[0] ?? null,
  transcript: (call.artifact?.messages ?? []).filter((m: { role: string }) => m.role !== "system").map((m: { role: string; message: string }) => `${m.role}: ${m.message}`),
};
const out = join("..", "docs", "evaluations", "runs", "voice-latency");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, `${values.label ?? values.variant}-${Date.now()}.json`), JSON.stringify(summary, null, 2));
writeFileSync(join(dir, "reply.pcm"), Buffer.concat(replies));
console.log(JSON.stringify({ ...summary, server: undefined, vapi: summary.vapi && { ...summary.vapi, turns: undefined } }, null, 2));
console.log("server turns", JSON.stringify(stored.rows[0]?.turns));
console.log("agent audio", join(dir, "reply.pcm"));
await db.end();
process.exit(0);
