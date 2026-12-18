import {
  createAppHealthClient,
  type AppHealthClient,
  type AppHealthClientOptions,
} from "@saas-maker/app-health";

import { enabledFleetOwnerMcp, openAiChallengeSecret, requestHostedRoute } from "./hosted.js";
import type { TechDataUsageEvent } from "./techdata-usage.js";
import type { HostedWorkerEnv } from "./oauth.js";

const APP_HEALTH_INGEST_ENDPOINT = "https://ingest.sassmaker.com/v1/ingest";
const APP_HEALTH_PRODUCT_ENDPOINT = "https://ingest.sassmaker.com/v1/product-events";
const AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";
const OPENAI_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";
const PROTECTED_RESOURCE_METADATA_PREFIX = "/.well-known/oauth-protected-resource";

export type AppHealthClientFactory = (env: HostedWorkerEnv) => AppHealthClient | null;

export interface RequestStageTiming {
  auth_ms?: number;
  upstream_ms?: number;
  techDataEvents?: TechDataUsageEvent[];
}

async function sendTechDataUsageEvents(env: HostedWorkerEnv, names: TechDataUsageEvent[]): Promise<void> {
  const key = env.APP_HEALTH_TECHDATA_INGEST_KEY?.trim();
  const environmentId = env.APP_HEALTH_TECHDATA_ENVIRONMENT_ID?.trim();
  if (!key || !environmentId) return;
  const now = Date.now();
  const response = await fetch(APP_HEALTH_PRODUCT_ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(1_500),
    body: JSON.stringify({
      schema_version: 1,
      batch_id: crypto.randomUUID(),
      environment_id: environmentId,
      events: names.map((name) => ({
        schemaVersion: "app-health.product-event.v1",
        event_id: crypto.randomUUID(),
        occurred_at: now,
        channel: "server",
        type: "event",
        path: "/techdata/mcp",
        name,
      })),
    }),
  });
  if (response.status !== 202) {
    await response.body?.cancel();
    console.warn("TechData usage rejected by App Health", response.status);
    return;
  }
  const receipt = await response.json() as { accepted?: unknown; duplicates?: unknown } | null;
  if (typeof receipt?.accepted !== "number" || typeof receipt.duplicates !== "number" ||
      receipt.accepted + receipt.duplicates !== names.length) {
    console.warn("TechData usage received an incomplete App Health receipt");
  }
}

let firstRequest = true;

function boundedDuration(ms: number): number {
  return Math.min(600_000, Math.max(0, Math.round(ms)));
}

export function appHealthRoute(request: Request, fleetOwnerEnabled = false): string | undefined {
  const url = new URL(request.url);
  if (url.pathname === "/health") return "/health";
  if (url.pathname === AUTHORIZATION_SERVER_METADATA_PATH) {
    return AUTHORIZATION_SERVER_METADATA_PATH;
  }
  if (url.pathname === OPENAI_CHALLENGE_PATH && openAiChallengeSecret(url.hostname)) {
    return OPENAI_CHALLENGE_PATH;
  }

  const directRoute = requestHostedRoute(url, fleetOwnerEnabled);
  if (directRoute) return url.pathname;

  if (!url.pathname.startsWith(`${PROTECTED_RESOURCE_METADATA_PREFIX}/`)) return undefined;
  const hostedPath = url.pathname.slice(PROTECTED_RESOURCE_METADATA_PREFIX.length);
  const protectedUrl = new URL(url);
  protectedUrl.pathname = hostedPath;
  const protectedRoute = requestHostedRoute(protectedUrl, fleetOwnerEnabled);
  if (protectedRoute?.audience !== "personal") return undefined;
  return `${PROTECTED_RESOURCE_METADATA_PREFIX}${hostedPath}`;
}

export function createConnectionsAppHealthClient(
  env: HostedWorkerEnv,
  fetchOverride?: AppHealthClientOptions["fetch"],
): AppHealthClient | null {
  const key = env.APP_HEALTH_INGEST_KEY?.trim();
  if (!key) return null;
  const environment = env.APP_HEALTH_ENVIRONMENT?.trim();
  const release = env.APP_HEALTH_RELEASE?.trim();

  return createAppHealthClient({
    key,
    endpoint: APP_HEALTH_INGEST_ENDPOINT,
    runtime: "worker",
    disableTimer: true,
    maxQueueSize: 1,
    maxRetries: 1,
    requestTimeoutMs: 1_500,
    ...(environment ? { environment } : {}),
    ...(release ? { release } : {}),
    ...(fetchOverride ? { fetch: fetchOverride } : {}),
  });
}

export async function monitorAppHealthRequest(
  request: Request,
  env: HostedWorkerEnv,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  handle: (stages: RequestStageTiming) => Promise<Response>,
  makeClient: AppHealthClientFactory = createConnectionsAppHealthClient,
): Promise<Response> {
  const cold = firstRequest ? 1 : 0;
  firstRequest = false;
  const stages: RequestStageTiming = {};
  const fleetOwnerEnabled = Boolean(enabledFleetOwnerMcp(env));
  const route = appHealthRoute(request, fleetOwnerEnabled);
  if (!route) return handle(stages);
  const url = new URL(request.url);
  const mcpRoute = requestHostedRoute(url, fleetOwnerEnabled);
  const isMcp = Boolean(mcpRoute);

  const started = performance.now();
  let status = 500;
  let totalMs: number | undefined;
  try {
    const response = await handle(stages);
    status = response.status;
    totalMs = boundedDuration(performance.now() - started);
    if (isMcp) {
      try {
        const timings = [`total;dur=${totalMs}`];
        for (const [name, ms] of [["auth", stages.auth_ms], ["upstream", stages.upstream_ms]] as const) {
          if (ms !== undefined) timings.push(`${name};dur=${boundedDuration(ms)}`);
        }
        const headers = new Headers(response.headers);
        headers.set("Server-Timing", timings.join(", "));
        return new Response(response.body, {
          status: response.status, statusText: response.statusText, headers,
        });
      } catch {
        // Header instrumentation must never change gateway behavior on failure.
      }
    }
    return response;
  } finally {
    try {
      if (status === 200 && stages.techDataEvents?.length) {
        const usageDelivery = sendTechDataUsageEvents(env, stages.techDataEvents).catch(() => {
          // Product metrics must not change tool behavior on collector failure.
          console.warn("TechData usage delivery to App Health failed");
        });
        ctx?.waitUntil(usageDelivery);
      }
      const techDataKey = mcpRoute?.id === "techdata" && env.APP_HEALTH_TECHDATA_ENVIRONMENT_ID?.trim()
        ? env.APP_HEALTH_TECHDATA_INGEST_KEY?.trim()
        : undefined;
      let monitoringEnv = env;
      if (techDataKey) {
        monitoringEnv = { ...env, APP_HEALTH_INGEST_KEY: techDataKey };
        // The scoped key identifies the environment independently of its display name.
        // Leaving the name out also makes App Health reject a product-wide key.
        delete monitoringEnv.APP_HEALTH_ENVIRONMENT;
      }
      const client = makeClient(monitoringEnv);
      if (client) {
        client.record({
          method: request.method,
          route,
          status_code: status,
          duration_ms: totalMs ?? boundedDuration(performance.now() - started),
        });
        if (isMcp) {
          try {
            const configuredRate = env.APP_HEALTH_STAGE_SAMPLE_RATE?.trim();
            const parsedRate = configuredRate ? Number(configuredRate) : NaN;
            const rate = Number.isFinite(parsedRate) && parsedRate >= 0 && parsedRate <= 1
              ? parsedRate : 0.1;
            if (Math.random() < rate) {
              const colo = request.cf?.colo;
              const release = env.APP_HEALTH_RELEASE;
              client.log("api.stage_timing", {
                level: "debug",
                props: {
                  route,
                  status,
                  total_ms: totalMs ?? boundedDuration(performance.now() - started),
                  edge_cache: "NONE",
                  inner_cache: "NONE",
                  colo: typeof colo === "string" && /^[A-Za-z0-9]{1,8}$/.test(colo) ? colo : "unknown",
                  cold,
                  ...(release && /^[A-Za-z0-9._-]{1,64}$/.test(release) ? { release } : {}),
                  ...(stages.auth_ms !== undefined ? { auth_ms: boundedDuration(stages.auth_ms) } : {}),
                  ...(stages.upstream_ms !== undefined ? { upstream_ms: boundedDuration(stages.upstream_ms) } : {}),
                },
              });
            }
          } catch {
            // Stage logging is fail-open, including sampling and client errors.
          }
        }
        const delivery = client.flush().catch(() => {
          // App Health is fail-open; transport diagnostics stay inside the client.
        });
        if (ctx) ctx.waitUntil(delivery);
        else void delivery;
      }
    } catch {
      // Monitoring must never change gateway behavior.
    }
  }
}
