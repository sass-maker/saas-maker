import { monitorAppHealthRequest, type RequestStageTiming } from "./app-health.js";
import { FLEET_QA_HEADER, techDataEventForTool } from "./techdata-usage.js";
import { enabledFleetOwnerMcp, fleetOwnerHostRequestAllowed, forwardsOAuthToken, openAiChallengeSecret, requestHostedRoute, routeForActivation } from "./hosted.js";
import {
  authorizeOAuthRequest,
  handleOAuthMetadataRequest,
  type HostedWorkerEnv,
} from "./oauth.js";
import { handleHostedRequest, productToken } from "./worker.js";

function authorizationUnavailable(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "OAuth authorization is temporarily unavailable." },
      id: null,
    },
    {
      status: 503,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "application/json",
        "Retry-After": "30",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

function openAiChallenge(request: Request, env: HostedWorkerEnv): Response | undefined {
  const url = new URL(request.url);
  if (url.pathname !== "/.well-known/openai-apps-challenge" || request.method !== "GET") {
    return undefined;
  }
  const secret = openAiChallengeSecret(url.hostname);
  const token = secret ? env[secret] : undefined;
  if (!token || token.length > 4_096 || /[\r\n\0]/u.test(token)) {
    return new Response("Not Found", { status: 404 });
  }
  return new Response(token, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handleRequest(request: Request, env: HostedWorkerEnv, stages: RequestStageTiming): Promise<Response> {
  const fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init);
  const challenge = openAiChallenge(request, env);
  if (challenge) return challenge;
  const metadata = await handleOAuthMetadataRequest(request, env, fetchImpl);
  if (metadata) return metadata;

  const url = new URL(request.url);
  const ownerBinding = enabledFleetOwnerMcp(env);
  const registered = requestHostedRoute(url, Boolean(ownerBinding));
  const fleetOwnerMcp = ownerBinding ? {
    async handle(upstreamRequest: Request): Promise<Response> {
      const started = performance.now();
      try {
        return await ownerBinding.handle(upstreamRequest);
      } finally {
        stages.upstream_ms = (stages.upstream_ms ?? 0) + Math.max(0, performance.now() - started);
      }
    },
  } : undefined;
  const activation = {
    ...(fleetOwnerMcp ? { fleetOwnerMcp } : {}),
    techdataFoodSource: env.TECHDATA_FOOD_SOURCE === "techdata",
    writeProducts: env.MCP_ENABLED_WRITE_PRODUCTS?.split(",").map((id) => id.trim()).filter(Boolean) ?? [],
  };
  // Verify the same delegated scopes that the activated dispatch route uses.
  const route = registered && routeForActivation(registered, activation.writeProducts);
  const upstreamFetch: typeof fetch = async (input, init) => {
    const started = performance.now();
    try {
      return await fetchImpl(input, init);
    } finally {
      stages.upstream_ms = (stages.upstream_ms ?? 0) + Math.max(0, performance.now() - started);
    }
  };
  if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
    return handleHostedRequest(request, fetchImpl, undefined, {
      key: env.APP_HEALTH_BROWSER_KEY ?? "",
    });
  }
  if (!route || route.audience === "public") {
    const onFoodToolSuccess = route?.id === "techdata" && request.headers.get(FLEET_QA_HEADER) !== "1"
      ? (toolName: string) => {
          const event = techDataEventForTool(toolName);
          if (!event) return;
          const events = stages.techDataEvents ??= [];
          if (events.length < 100) events.push(event);
        }
      : undefined;
    return handleHostedRequest(request, upstreamFetch, undefined, undefined, activation, onFoodToolSuccess);
  }

  const authStarted = performance.now();
  const authorization = await authorizeOAuthRequest(request, route, env).finally(() => {
    stages.auth_ms = Math.max(0, performance.now() - authStarted);
  });
  if (authorization.status === "unavailable" || authorization.status === "misconfigured") {
    return authorizationUnavailable();
  }
  if (authorization.status !== "authorized") return handleHostedRequest(request, upstreamFetch, undefined, undefined, activation);

  return handleHostedRequest(request, upstreamFetch, {
    grant: authorization.grant,
    upstreamToken: forwardsOAuthToken(route)
      ? authorization.accessToken
      : productToken(env, route),
  }, undefined, activation);
}

export default {
  async fetch(
    request: Request,
    env: HostedWorkerEnv,
    ctx?: Pick<ExecutionContext, "waitUntil">,
  ): Promise<Response> {
    if (!fleetOwnerHostRequestAllowed(new URL(request.url), Boolean(enabledFleetOwnerMcp(env)))) {
      return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    return monitorAppHealthRequest(request, env, ctx, (stages) => handleRequest(request, env, stages));
  },
} satisfies ExportedHandler<HostedWorkerEnv>;
