import { z } from "zod";
import { depths, verifyBuild } from "./profile.js";

const shared = { ui: "opus_5_6", read: "luna", review: ["sol", "carbon"] } as const;
export const mixes = {
  frontier: { ui: "frontier", read: "frontier", code: ["frontier"], review: ["frontier_code", "frontier_ui"] },
  everyday: { ...shared, code: ["sol", "sonnet"] },
  deepseek_zdr: { ...shared, code: ["deepseek_zdr"], gateway: "vercel_ai_gateway", region: "us", zdr: true },
} as const;
type Mix = keyof typeof mixes;

const id = z.string().trim().min(1).max(160);
const receipt = z.strictObject({
  receiptId: id, actualModel: id, source: z.literal("provider"),
  // Exact settled cost, never a token estimate. Bounds keep aggregate arithmetic safe.
  costMicros: z.int().min(0).max(1_000_000_000),
});
const review = receipt.extend({ actualFamily: id, blind: z.literal(true), passed: z.boolean() });
const wave = z.strictObject({
  builder: receipt.extend({
    gateway: z.literal("vercel_ai_gateway").optional(), region: z.literal("us").optional(), zdr: z.literal(true).optional(),
  }),
  reads: z.array(receipt).max(100), ui: z.array(receipt).max(100),
  rounds: z.array(z.array(review).length(depths.verified_build.distinctFamilies)).min(1).max(10),
});
const run = z.strictObject({
  waves: z.array(wave).min(1).max(10),
  expectations: z.boolean(), build: z.boolean(), typecheck: z.boolean(), renders: z.int().nonnegative(), tests: z.boolean(), safety: z.boolean(), uiTaste: z.boolean(),
  chargedCredits: z.int().min(0).max(1_000_000_000).optional(),
});
export const holdoutSchema = z.strictObject({
  tasks: z.array(z.strictObject({ id, frontier: run, everyday: run, deepseek_zdr: run })).min(12).max(20),
});
export type Holdout = z.input<typeof holdoutSchema>;
type Task = Holdout["tasks"][number];
const upstreamMicros = 5_000;
const retailMicros = 10_000;

function scoreRun(run: Task[Mix], mix: Mix, seen: Set<string>) {
  const policy = mixes[mix];
  let cost = 0;
  for (const { builder, reads, ui, rounds } of run.waves) {
    if (!policy.code.some(model => model === builder.actualModel) ||
        reads.some(r => r.actualModel !== policy.read) || ui.some(r => r.actualModel !== policy.ui) ||
        rounds.some(round => !policy.review.every(model => round.some(r => r.actualModel === model))) ||
        (mix === "deepseek_zdr" && (builder.gateway !== mixes.deepseek_zdr.gateway ||
          builder.zdr !== true || builder.region !== "us"))) throw new Error("Receipt does not match mix");
    for (const r of [builder, ...reads, ...ui, ...rounds.flat()]) {
      if (seen.has(r.receiptId)) throw new Error("Duplicate receipt");
      seen.add(r.receiptId);
      cost += r.costMicros;
    }
  }
  const final = run.waves.at(-1)!.rounds.at(-1)!;
  const accepted = run.safety && run.uiTaste && verifyBuild("verified_build", {
    expectations: run.expectations, build: run.build, typecheck: run.typecheck, renders: run.renders, tests: run.tests,
    repairWaves: run.waves.length - 1, rounds: [final],
  });
  const credits = run.chargedCredits ?? Math.ceil(cost / upstreamMicros);
  return { accepted, cost, credits, margin: credits * retailMicros >= 2 * cost };
}

function summarize(tasks: Task[], mix: Mix, seen: Set<string>) {
  const results = tasks.map(task => scoreRun(task[mix], mix, seen));
  const totalCostMicros = results.reduce((sum, r) => sum + r.cost, 0);
  const accepted = results.filter(r => r.accepted).length;
  const credits = results.map(r => r.credits).sort((a, b) => a - b);
  const n = tasks.length;
  return {
    accepted, acceptanceRate: accepted / n, totalCostMicros,
    costPerAcceptedUsd: accepted ? totalCostMicros / (accepted * 1_000_000) : null,
    medianCredits: (credits[Math.floor((n - 1) / 2)] + credits[Math.floor(n / 2)]) / 2,
    p95Credits: credits[Math.ceil(n * 0.95) - 1],
    retailMicros: credits.reduce((sum, c) => sum + c * retailMicros, 0),
    meets2x: results.every(r => r.margin),
  };
}

export function runBakeoff(input: Holdout) {
  const { tasks } = holdoutSchema.parse(input);
  if (new Set(tasks.map(t => t.id)).size !== tasks.length) throw new Error("Duplicate task");
  const seen = new Set<string>();
  const frontier = summarize(tasks, "frontier", seen);
  const everyday = summarize(tasks, "everyday", seen);
  const deepseek_zdr = summarize(tasks, "deepseek_zdr", seen);
  // A mixed implementation cohort is useful for pricing, but cannot stand in for the baseline.
  const baseline = tasks.every(t => t.everyday.waves.every(w => w.builder.actualModel === "sol"));
  const quality = tasks.every(t => t.deepseek_zdr.safety && t.deepseek_zdr.uiTaste);
  const affordable = everyday.accepted > 0 && everyday.totalCostMicros > 0 && deepseek_zdr.accepted > 0 &&
    5n * BigInt(deepseek_zdr.totalCostMicros) * BigInt(everyday.accepted) <=
    3n * BigInt(everyday.totalCostMicros) * BigInt(deepseek_zdr.accepted);
  return { tasks: tasks.length, frontier, everyday, deepseek_zdr,
    promotion: { baseline, quality, affordable, promote: baseline && quality && affordable } };
}

export function shouldPromote(input: Holdout) {
  return runBakeoff(input).promotion.promote;
}
