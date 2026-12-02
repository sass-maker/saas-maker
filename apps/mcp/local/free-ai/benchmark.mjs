import { z } from "zod";

const label = z.string().min(1).max(240);
const explanation = z.string().max(1_200);
const amount = z.number().nonnegative();
const rate = z.number().min(0).max(1);
const model = z.object({ id: label, model: label, provider: label });
const route = z.object({ id: label, reason: explanation });

export const benchmarkFixtureSchema = z.object({
  ok: z.literal(true),
  source: z.literal("fixture"),
  fixture_id: label,
  generated_at: z.string().datetime(),
  privacy: z.object({
    stores_prompt_text: z.literal(false),
    uses_synthetic_benchmarks: z.literal(true),
  }),
  cost_basis: z.object({ unit: label, note: explanation }),
  workloads: z.array(z.object({
    id: label,
    label,
    prompt_class: label,
    description: explanation,
  })).max(100),
  candidates: z.array(model.extend({
    quality_tier: z.enum(["low", "medium", "high"]),
    cost_usd_per_1m_tokens: amount,
    latency_ms_p50: amount,
    latency_ms_p90: amount,
    success_rate: rate,
    cooldown_until: amount,
    status: z.enum(["available", "degraded", "cooldown", "exhausted"]),
    headroom: amount,
    score: z.number(),
  })).max(100),
  routes_by_workload: z.array(z.object({
    workload_id: label,
    recommended: model.extend({ reason: explanation }),
    alternates: z.array(route).max(100),
  })).max(100),
  experiments: z.array(z.object({
    id: label,
    label,
    recorded_at: z.string().datetime(),
    change: explanation,
    notes: explanation,
    baseline_id: label.optional(),
    metrics: z.object({
      avg_success_rate: rate,
      avg_latency_ms: amount,
      estimated_cost_usd_per_1k_req: amount,
      fallback_rate: rate,
    }),
  })).max(100),
});
