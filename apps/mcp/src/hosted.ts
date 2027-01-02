import { APP_DEFINITIONS, type AppDefinition, PUBLIC_RESEARCH_RANKING_PATHS } from "./apps.js";

export type HostedAudience = "personal" | "public";

interface HostedRouteBase {
  id: string;
  audience: HostedAudience;
  hosts: readonly string[];
  challengeSecret?: OpenAIChallengeSecret;
  publicMonitor?: boolean;
  authMode?: "federated" | "owner-token" | "owner-federated";
  oauthAudience?: string;
  scope?: string;
  writeScope?: string;
  preserveLegacyReads?: boolean;
  requiresDelegatedRead?: boolean;
  toolScopes?: Readonly<Record<string, readonly string[]>>;
  tokenSecret?: PrivateTokenSecret;
  productionStatus?: "prepared";
  endpointWithheld?: true;
}

export type PrivateTokenSecret = "SETLINE_MCP_TOKEN";

export type OpenAIChallengeSecret =
  | "OPENAI_CHALLENGE_CALORIE"
  | "OPENAI_CHALLENGE_ANIME_LIST"
  | "OPENAI_CHALLENGE_ANIME_LIST_PUBLIC"
  | "OPENAI_CHALLENGE_STARBOARD"
  | "OPENAI_CHALLENGE_HIGH_SIGNAL"
  | "OPENAI_CHALLENGE_SIGNIFICANT_HOBBIES"
  | "OPENAI_CHALLENGE_RESEARCH_PAPERS"
  | "OPENAI_CHALLENGE_SWE_INTERVIEW_PREP"
  | "OPENAI_CHALLENGE_SAAS_MAKER"
  | "OPENAI_CHALLENGE_DRANK";

export interface AdapterHostedRouteDefinition extends HostedRouteBase {
  kind: "adapter";
  app: AppDefinition;
}

export interface NativeHostedRouteDefinition extends HostedRouteBase {
  kind: "native";
  serverName: string;
  upstreamUrl: string;
  upstreamTimeoutMs?: number;
  allowedTools?: readonly string[];
}

export type HostedRouteDefinition =
  | AdapterHostedRouteDefinition
  | NativeHostedRouteDefinition;

// Owner-only connection. Kept outside the public route directory and monitor
// roster until an explicit private binding and runtime enablement exist.
export const FLEET_OWNER_MCP_RESOURCE = "https://mcp.sassmaker.com/fleet-owner/mcp";
export const FLEET_OWNER_MCP_SCOPE = "fleet-owner.read";
const FLEET_OWNER_MCP_URL = new URL(FLEET_OWNER_MCP_RESOURCE);
const FLEET_OWNER_METADATA_URLS = [
  new URL("/.well-known/oauth-authorization-server", FLEET_OWNER_MCP_URL).href,
  new URL(`/.well-known/oauth-protected-resource${FLEET_OWNER_MCP_URL.pathname}`, FLEET_OWNER_MCP_URL).href,
];

export interface FleetOwnerMcpBinding {
  handle(request: Request): Promise<Response>;
}

export interface FleetOwnerMcpEnv {
  MCP_ENABLED_FLEET_OWNER_READ?: string;
  FLEET_OWNER_MCP?: FleetOwnerMcpBinding;
}

const FLEET_OWNER_MCP_ROUTE: NativeHostedRouteDefinition = Object.freeze({
  id: "fleet-owner",
  kind: "native",
  audience: "personal",
  hosts: ["mcp.sassmaker.com"],
  authMode: "owner-federated",
  oauthAudience: FLEET_OWNER_MCP_RESOURCE,
  scope: FLEET_OWNER_MCP_SCOPE,
  productionStatus: "prepared",
  serverName: "app-health-fleet-owner",
  // This is the fixed Request URL for the named private binding; never fetch it
  // over the public network.
  upstreamUrl: FLEET_OWNER_MCP_RESOURCE,
  allowedTools: Object.freeze([
    "list_project_readiness",
    "get_project_readiness",
    "list_project_collections",
    "list_domain_outcomes",
  ]),
});

export function enabledFleetOwnerMcp(env: FleetOwnerMcpEnv): FleetOwnerMcpBinding | undefined {
  return env.MCP_ENABLED_FLEET_OWNER_READ === "1" && typeof env.FLEET_OWNER_MCP?.handle === "function"
    ? env.FLEET_OWNER_MCP
    : undefined;
}

// This previously unprovisioned custom domain hosts the private owner
// connection only. Keep the prepared SaaS Maker route and unrelated public
// documents unavailable there when the custom domain is attached.
export function fleetOwnerHostRequestAllowed(url: URL, fleetOwnerEnabled: boolean): boolean {
  if (url.hostname !== FLEET_OWNER_MCP_URL.hostname) return true;
  return fleetOwnerEnabled && (
    url.href === FLEET_OWNER_MCP_RESOURCE || FLEET_OWNER_METADATA_URLS.includes(url.href)
  );
}

export function requestHostedRoute(url: URL, fleetOwnerEnabled = false): HostedRouteDefinition | undefined {
  if (fleetOwnerEnabled && url.href === FLEET_OWNER_MCP_RESOURCE) return FLEET_OWNER_MCP_ROUTE;
  if (url.hostname === FLEET_OWNER_MCP_URL.hostname) return undefined;
  return hostedRoute(url.pathname, url.hostname);
}

export function forwardsOAuthToken(route: HostedRouteDefinition): boolean {
  return route.authMode === "federated" || route.authMode === "owner-federated";
}

const researchPapers = APP_DEFINITIONS["research-papers"];

const hostedResearchPapers: AppDefinition = {
  ...researchPapers,
  serverName: "fleet-research-papers-public-readonly",
  baseUrl: "https://papers.highsignal.app",
  instructions:
    "Read-only approved public Research Papers exports. Local corpus search, detail, similarity, paid-answer/RAG, ingest, enrichment, raw databases, PDFs, and operator controls are unavailable.",
  operations: {
    hot: {
      baseUrl: "https://papers.highsignal.app",
      path: () => PUBLIC_RESEARCH_RANKING_PATHS.hot,
      mode: "public-static",
    },
    sleepers: {
      baseUrl: "https://papers.highsignal.app",
      path: () => PUBLIC_RESEARCH_RANKING_PATHS.sleepers,
      mode: "public-static",
    },
    path: {
      baseUrl: "https://papers.highsignal.app",
      path: () => "/paths.json",
      mode: "public-static",
    },
  },
  tools: {
    list_hot_papers: {
      ...researchPapers.tools.list_hot_papers!,
      description: "Retrieve bounded current hot-paper signals from the approved public export.",
      mode: "public-static",
    },
    list_sleepers: {
      ...researchPapers.tools.list_sleepers!,
      description:
        "Retrieve bounded high-quality under-recognized papers from the approved public export.",
      mode: "public-static",
    },
    get_reading_path: {
      ...researchPapers.tools.get_reading_path!,
      mode: "public-static",
    },
  },
};

export const HOSTED_ROUTES: Readonly<Record<string, HostedRouteDefinition>> = Object.freeze({
  "/anchor/mcp": {
    id: "anchor",
    kind: "native",
    audience: "personal",
    hosts: ["anchor-mcp.significanthobbies.com", "mcp.significanthobbies.com"],
    authMode: "federated",
    oauthAudience: "https://mcp.significanthobbies.com/anchor/mcp",
    scope: "anchor.read",
    requiresDelegatedRead: true,
    serverName: "anchor-by-significant-hobbies",
    upstreamUrl: "https://anchor-icloud-mcp.sarthakagrawal927.workers.dev/mcp",
    upstreamTimeoutMs: 45_000,
    toolScopes: {
      connect_icloud: ["anchor.read"],
      get_icloud_connection: ["anchor.read"],
      request_icloud_disconnect: ["anchor.read"],
      anchor_get_capabilities: ["anchor.read"],
      anchor_list_records: ["anchor.read"],
      anchor_get_record: ["anchor.read"],
    },
  },
  "/calorie/mcp": {
    id: "calorie",
    kind: "native",
    audience: "personal",
    hosts: ["calorie-mcp.significanthobbies.com"],
    challengeSecret: "OPENAI_CHALLENGE_CALORIE",
    authMode: "federated",
    oauthAudience: "https://mcp.significanthobbies.com/calorie/mcp",
    scope: "calorie.read",
    writeScope: "calorie.write",
    preserveLegacyReads: true,
    serverName: "calorie-by-significant-hobbies",
    upstreamUrl: "https://calorie-icloud-mcp.sarthakagrawal927.workers.dev/mcp",
    upstreamTimeoutMs: 45_000,
    toolScopes: {
      connect_icloud: ["calorie.read"],
      get_icloud_connection: ["calorie.read"],
      request_icloud_disconnect: ["calorie.read"],
      get_daily_nutrition: ["calorie.read"],
      get_nutrition_history: ["calorie.read"],
      search_saved_foods: ["calorie.read"],
      list_goal_cycles: ["calorie.read"],
      get_journal_record_schema: ["calorie.read"],
      list_journal_records: ["calorie.read"],
      get_journal_record: ["calorie.read"],
      disconnect_icloud: ["calorie.read", "calorie.write"],
      create_journal_record: ["calorie.read", "calorie.write"],
      update_journal_record: ["calorie.read", "calorie.write"],
      delete_journal_record: ["calorie.read", "calorie.write"],
      log_saved_food: ["calorie.read", "calorie.write"],
    },
  },
  "/setline/mcp": {
    id: "setline",
    kind: "adapter",
    audience: "personal",
    hosts: ["setline-mcp.significanthobbies.com"],
    authMode: "owner-token",
    scope: "setline.read",
    tokenSecret: "SETLINE_MCP_TOKEN",
    app: APP_DEFINITIONS.setline,
  },
  "/personal-apps/mcp": {
    id: "personal-apps",
    kind: "native",
    audience: "personal",
    hosts: ["personal-apps-mcp.significanthobbies.com"],
    authMode: "federated",
    oauthAudience: "https://mcp.significanthobbies.com/personal-apps/mcp",
    scope: "personal-apps.read",
    productionStatus: "prepared",
    serverName: "significant-hobbies-personal-apps",
    upstreamUrl: "https://personal-platform.sarthakagrawal927.workers.dev/mcp",
  },
  "/anime-list/mcp": {
    id: "anime-list",
    kind: "native",
    audience: "personal",
    hosts: ["anime-mcp.significanthobbies.com"],
    challengeSecret: "OPENAI_CHALLENGE_ANIME_LIST",
    authMode: "federated",
    oauthAudience: "https://mcp.significanthobbies.com/anime-list/mcp",
    scope: "anime-list.read",
    writeScope: "anime-list.write",
    preserveLegacyReads: true,
    toolScopes: {
      search_anime: ["anime-list.read"],
      search_manga: ["anime-list.read"],
      list_search_fields: ["anime-list.read"],
      list_filter_actions: ["anime-list.read"],
      get_anime_detail: ["anime-list.read"],
      get_manga_detail: ["anime-list.read"],
      get_anime_stats: ["anime-list.read"],
      get_manga_stats: ["anime-list.read"],
      get_random_anime: ["anime-list.read"],
      list_watchlist: ["anime-list.read"],
      list_manga_watchlist: ["anime-list.read"],
      list_watchlist_tags: ["anime-list.read"],
      get_watchlist_enriched: ["anime-list.read"],
      get_manga_watchlist_enriched: ["anime-list.read"],
      semantic_search: ["anime-list.read"],
      get_similar_titles: ["anime-list.read"],
      get_franchise: ["anime-list.read"],
      get_streaming_links: ["anime-list.read"],
      get_seasonal_anime: ["anime-list.read"],
      get_watchlist: ["anime-list.read"],
      get_watchlist_entry: ["anime-list.read"],
      get_watchlist_stats: ["anime-list.read"],
      get_schedule_items: ["anime-list.read"],
      get_schedule_timeline: ["anime-list.read"],
      list_library_tags: ["anime-list.read"],
      discover_titles: ["anime-list.read"],
      get_released_sequels: ["anime-list.read"],
      get_upcoming_sequels: ["anime-list.read"],
      get_user_preferences: ["anime-list.read"],
      get_recommendation_feedback: ["anime-list.read"],
      get_franchise_updates: ["anime-list.read"],
      get_catalog_updates: ["anime-list.read"],
      upsert_watchlist_entries: ["anime-list.read", "anime-list.write"],
      remove_watchlist_entries: ["anime-list.read", "anime-list.write"],
      manage_watchlist_tags: ["anime-list.read", "anime-list.write"],
      update_user_preferences: ["anime-list.read", "anime-list.write"],
      record_recommendation_feedback: ["anime-list.read", "anime-list.write"],
      set_franchise_monitor: ["anime-list.read", "anime-list.write"],
    },
    serverName: "anime-list-by-significant-hobbies",
    upstreamUrl: "https://anime.significanthobbies.com/api/mcp",
  },
  "/anime-list-public/mcp": {
    id: "anime-list-public",
    kind: "native",
    audience: "public",
    hosts: ["catalog-anime-mcp.significanthobbies.com"],
    challengeSecret: "OPENAI_CHALLENGE_ANIME_LIST_PUBLIC",
    productionStatus: "prepared",
    serverName: "anime-list-public-by-significant-hobbies",
    upstreamUrl: "https://anime.significanthobbies.com/api/mcp",
    allowedTools: [
      "search_anime",
      "search_manga",
      "get_anime_detail",
      "get_manga_detail",
      "get_anime_stats",
      "get_random_anime",
    ],
  },
  "/starboard/mcp": {
    id: "starboard",
    kind: "adapter",
    audience: "public",
    hosts: ["starboard-mcp.codevetter.com"],
    challengeSecret: "OPENAI_CHALLENGE_STARBOARD",
    app: APP_DEFINITIONS.starboard,
  },
  "/high-signal/mcp": {
    id: "high-signal",
    kind: "adapter",
    audience: "public",
    hosts: ["mcp.highsignal.app"],
    challengeSecret: "OPENAI_CHALLENGE_HIGH_SIGNAL",
    app: APP_DEFINITIONS["high-signal"],
  },
  "/techdata/mcp": {
    id: "techdata",
    kind: "adapter",
    audience: "public",
    hosts: ["mcp.highsignal.app"],
    publicMonitor: true,
    app: APP_DEFINITIONS.techdata,
  },
  "/significant-hobbies/mcp": {
    id: "significant-hobbies",
    kind: "adapter",
    audience: "public",
    hosts: ["hobbies-mcp.significanthobbies.com"],
    challengeSecret: "OPENAI_CHALLENGE_SIGNIFICANT_HOBBIES",
    app: APP_DEFINITIONS["significant-hobbies"],
  },
  "/paths/mcp": {
    id: "paths", audience: "public", kind: "adapter", publicMonitor: true,
    hosts: ["hobbies-mcp.significanthobbies.com"], app: APP_DEFINITIONS.paths,
  },
  "/research-papers/mcp": {
    id: "research-papers",
    kind: "adapter",
    audience: "public",
    hosts: ["papers-mcp.highsignal.app"],
    challengeSecret: "OPENAI_CHALLENGE_RESEARCH_PAPERS",
    app: hostedResearchPapers,
  },
  // Native learning-record server in the product. Write tools are reachable
  // only while MCP_ENABLED_WRITE_PRODUCTS includes "swe-interview-prep".
  "/swe-interview-prep/mcp": {
    id: "swe-interview-prep",
    kind: "native",
    audience: "personal",
    hosts: ["learn-mcp.significanthobbies.com"],
    challengeSecret: "OPENAI_CHALLENGE_SWE_INTERVIEW_PREP",
    authMode: "federated",
    oauthAudience: "https://mcp.significanthobbies.com/swe-interview-prep/mcp",
    scope: "swe-interview-prep.read",
    writeScope: "swe-interview-prep.write",
    preserveLegacyReads: true,
    serverName: "swe-interview-prep-learning",
    upstreamUrl: "https://learn.significanthobbies.com/api/mcp",
    toolScopes: {
      get_daily_learning_priority: ["swe-interview-prep.read"],
      get_learning_progress: ["swe-interview-prep.read"],
      get_current_learning_check: ["swe-interview-prep.read"],
      get_initial_assessment_plan: ["swe-interview-prep.read"],
      get_recent_attempts: ["swe-interview-prep.read"],
      search_curriculum: ["swe-interview-prep.read"],
      get_curriculum_item: ["swe-interview-prep.read"],
      list_learning_roadmaps: ["swe-interview-prep.read"],
      get_software_wars_status: ["swe-interview-prep.read"],
      get_software_wars_leaderboard: ["swe-interview-prep.read"],
      browse_scale_toolkit: ["swe-interview-prep.read"],
      search_system_design_cases: ["swe-interview-prep.read"],
      get_system_design_case: ["swe-interview-prep.read"],
      get_learning_profile: ["swe-interview-prep.read"],
      update_learning_profile: ["swe-interview-prep.read", "swe-interview-prep.write"],
      get_knowledge_state: ["swe-interview-prep.read"],
      create_course: ["swe-interview-prep.read", "swe-interview-prep.write"],
      get_course: ["swe-interview-prep.read"],
      list_courses: ["swe-interview-prep.read"],
      update_course: ["swe-interview-prep.read", "swe-interview-prep.write"],
      start_learning_session: ["swe-interview-prep.read", "swe-interview-prep.write"],
      update_learning_session: ["swe-interview-prep.read", "swe-interview-prep.write"],
      complete_learning_session: ["swe-interview-prep.read", "swe-interview-prep.write"],
      get_learning_session: ["swe-interview-prep.read"],
      get_learning_history: ["swe-interview-prep.read"],
      submit_assessment: ["swe-interview-prep.read", "swe-interview-prep.write"],
      get_assessment_history: ["swe-interview-prep.read"],
      save_learning_resource: ["swe-interview-prep.read", "swe-interview-prep.write"],
      update_learning_resource: ["swe-interview-prep.read", "swe-interview-prep.write"],
      get_learning_resource: ["swe-interview-prep.read"],
      list_learning_resources: ["swe-interview-prep.read"],
      report_curriculum_gap: ["swe-interview-prep.read", "swe-interview-prep.write"],
      update_curriculum_gap: ["swe-interview-prep.read", "swe-interview-prep.write"],
      list_curriculum_gaps: ["swe-interview-prep.read"],
      override_daily_learning_priority: ["swe-interview-prep.read", "swe-interview-prep.write"],
      delete_learning_record: ["swe-interview-prep.read", "swe-interview-prep.write"],
    },
  },
  "/saas-maker/mcp": {
    id: "saas-maker",
    kind: "adapter",
    audience: "public",
    hosts: ["mcp.sassmaker.com"],
    challengeSecret: "OPENAI_CHALLENGE_SAAS_MAKER",
    productionStatus: "prepared",
    endpointWithheld: true,
    app: APP_DEFINITIONS["saas-maker"],
  },
  "/drank/mcp": {
    id: "drank",
    kind: "adapter",
    audience: "public",
    hosts: ["domains-mcp.sassmaker.com"],
    challengeSecret: "OPENAI_CHALLENGE_DRANK",
    productionStatus: "prepared",
    app: APP_DEFINITIONS.drank,
  },
});

export const PRIVATE_HOSTED_PATHS = Object.freeze(
  Object.entries(HOSTED_ROUTES)
    .filter(([, route]) => route.audience === "personal")
    .map(([path]) => path),
);

export const PRIVATE_HOSTED_SCOPES = Object.freeze(
  Object.values(HOSTED_ROUTES)
    .filter((route) => route.audience === "personal")
    .flatMap((route) => route.writeScope ? [route.scope!, route.writeScope] : [route.scope!]),
);

function compatibilityHost(hostname: string): boolean {
  return hostname === "mcp.example" ||
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname.endsWith(".workers.dev");
}

export function hostedRoute(
  pathname: string,
  hostname?: string,
): HostedRouteDefinition | undefined {
  const route = HOSTED_ROUTES[pathname];
  if (!route || !hostname || compatibilityHost(hostname) || route.hosts.includes(hostname)) return route;
  return undefined;
}

export function openAiChallengeSecret(hostname: string): OpenAIChallengeSecret | undefined {
  for (const route of Object.values(HOSTED_ROUTES)) {
    if (route.challengeSecret && route.hosts.includes(hostname)) return route.challengeSecret;
  }
  return undefined;
}

export function oauthResource(route: HostedRouteDefinition, fallback: string): string {
  return route.oauthAudience ?? fallback;
}

export function routeForActivation(route: HostedRouteDefinition, writeProducts: readonly string[]): HostedRouteDefinition {
  if (route.kind === "native" && route.id === "anchor" && writeProducts.includes("anchor-icloud-read")) {
    const anchorWrites = writeProducts.includes("anchor-icloud") && writeProducts.includes("anchor");
    const metadataQualification = anchorWrites && writeProducts.includes("anchor-icloud-metadata");
    const commandQualification = writeProducts.includes("anchor-icloud-commands");
    const renewal = writeProducts.includes("anchor-icloud-renewal");
    const execution = writeProducts.includes("anchor-icloud-execution");
    const executionJobs = execution && commandQualification && writeProducts.includes("anchor-icloud-execution-jobs");
    const nativeParity = executionJobs && writeProducts.includes("anchor-icloud-native-parity");
    return {
      ...route,
      ...(anchorWrites ? { writeScope: "anchor.icloud.write", preserveLegacyReads: true } : {}),
      toolScopes: {
        connect_icloud: ["anchor.read"],
        get_icloud_connection: ["anchor.read"],
        request_icloud_disconnect: ["anchor.read"],
        anchor_get_capabilities: ["anchor.read"],
        anchor_list_records: ["anchor.read"],
        anchor_get_record: ["anchor.read"],
        ...(anchorWrites ? {
          disconnect_icloud: ["anchor.read", "anchor.icloud.write"],
          anchor_create_tag: ["anchor.read", "anchor.icloud.write"],
          anchor_update_tag: ["anchor.read", "anchor.icloud.write"],
        } : {}),
        ...(metadataQualification ? {
          anchor_create_project: ["anchor.read", "anchor.icloud.write"],
          anchor_update_project: ["anchor.read", "anchor.icloud.write"],
          anchor_create_goal: ["anchor.read", "anchor.icloud.write"],
          anchor_update_goal: ["anchor.read", "anchor.icloud.write"],
        } : {}),
        ...(renewal ? {
          list_icloud_devices: ["anchor.read"],
          ...(anchorWrites ? {
            begin_icloud_device_enrollment: ["anchor.read", "anchor.icloud.write"],
            revoke_icloud_device: ["anchor.read", "anchor.icloud.write"],
          } : {}),
        } : {}),
        ...(execution ? {
          get_device_execution_status: ["anchor.read"],
          get_device_execution_job: ["anchor.read"],
          list_device_execution_devices: ["anchor.read"],
          ...(anchorWrites ? {
            begin_device_execution_enrollment: ["anchor.read", "anchor.icloud.write"],
            revoke_device_execution: ["anchor.read", "anchor.icloud.write"],
          } : {}),
        } : {}),
        ...(executionJobs ? {
          anchor_get_native_state: ["anchor.read"],
          anchor_get_native_plan_block: ["anchor.read"],
          ...(anchorWrites ? { anchor_execute_command: ["anchor.read", "anchor.icloud.write"] } : {}),
        } : {}),
        ...(nativeParity ? {
          anchor_get_native_records: ["anchor.read"],
          anchor_get_three_things: ["anchor.read"],
          anchor_get_checklist: ["anchor.read"],
          anchor_get_planner_day: ["anchor.read"],
          anchor_get_native_analytics: ["anchor.read"],
        } : {}),
        ...(writeProducts.includes("anchor-hosted-journal") ? {
          get_hosted_journal_status: ["anchor.read"],
          list_hosted_devices: ["anchor.read"],
          anchor_hosted_get_record: ["anchor.read"],
          anchor_hosted_list_records: ["anchor.read"],
          anchor_hosted_get_planner_day: ["anchor.read"],
          anchor_hosted_get_analytics: ["anchor.read"],
          anchor_hosted_get_quarter_goal_review: ["anchor.read"],
          anchor_hosted_list_quarter_review_items: ["anchor.read"],
          anchor_hosted_get_category_drift: ["anchor.read"],
          anchor_hosted_timer_status: ["anchor.read"],
          ...(anchorWrites ? {
            begin_hosted_journal_migration: ["anchor.read","anchor.icloud.write"],
            begin_hosted_device_enrollment: ["anchor.read","anchor.icloud.write"],
            revoke_hosted_device_access: ["anchor.read","anchor.icloud.write"],
            revoke_hosted_journal_access: ["anchor.read","anchor.icloud.write"],
            anchor_hosted_execute: ["anchor.read","anchor.icloud.write"],
            anchor_hosted_timer_command: ["anchor.read","anchor.icloud.write"],
          } : {}),
        } : {}),
        ...(commandQualification ? {
          anchor_list_devices: ["anchor.read"],
          anchor_get_command_status: ["anchor.read"],
          ...(anchorWrites ? { anchor_queue_command: ["anchor.read", "anchor.icloud.write"] } : {}),
        } : {}),
      },
    };
  }
  if (route.kind === "native" && route.id === "calorie" && writeProducts.includes("calorie-icloud-renewal")) {
    route = {
      ...route,
      toolScopes: {
        ...route.toolScopes,
        list_icloud_devices: ["calorie.read"],
        begin_icloud_device_enrollment: ["calorie.read", "calorie.write"],
        revoke_icloud_device: ["calorie.read", "calorie.write"],
      },
    };
  }
  if (route.kind === "native" && route.id === "calorie" && writeProducts.includes("calorie-icloud-execution")) {
    route = {
      ...route,
      toolScopes: {
        ...route.toolScopes,
        get_device_execution_status: ["calorie.read"],
        get_device_execution_job: ["calorie.read"],
        list_device_execution_devices: ["calorie.read"],
        begin_device_execution_enrollment: ["calorie.read", "calorie.write"],
        revoke_device_execution: ["calorie.read", "calorie.write"],
        ...(writeProducts.includes("calorie-icloud-execution-jobs") ? {
          calorie_execute_device_tool: ["calorie.read", "calorie.write"],
        } : {}),
      },
    };
  }
  if (route.kind === "native" && route.id === "calorie" && writeProducts.includes("calorie-hosted-journal")) {
    route = {
      ...route,
      toolScopes: {
        ...route.toolScopes,
        begin_hosted_journal_migration: ["calorie.read", "calorie.write"],
        get_daily_metrics: ["calorie.read"],
        list_events: ["calorie.read"],
        list_workouts: ["calorie.read"],
        get_workout: ["calorie.read"],
        save_workout: ["calorie.read", "calorie.write"],
        delete_workout: ["calorie.read", "calorie.write"],
        list_reports: ["calorie.read"],
        get_report: ["calorie.read"],
        list_markers: ["calorie.read"],
        get_history: ["calorie.read"],
        compare_reports: ["calorie.read"],
        stage_report_import: ["calorie.read"],
        confirm_report_import: ["calorie.read", "calorie.write"],
        delete_report: ["calorie.read", "calorie.write"],
        set_daily_context: ["calorie.read", "calorie.write"],
        set_routine_check_in: ["calorie.read", "calorie.write"],
        begin_hosted_device_recovery: ["calorie.read", "calorie.write"],
        request_app_screenshot: ["calorie.read", "calorie.write"],
        get_hosted_journal_status: ["calorie.read"],
        revoke_hosted_journal_access: ["calorie.read", "calorie.write"],
      },
    };
  }
  if (!route.preserveLegacyReads || !route.writeScope || writeProducts.includes(route.id)) return route;
  const write = route.writeScope;
  const toolScopes = Object.fromEntries(Object.entries(route.toolScopes ?? {}).filter(([, scopes]) => !scopes.includes(write)));
  const { writeScope: _disabledWrite, ...readRoute } = route;
  return { ...readRoute, toolScopes };
}

export function initialOAuthScope(route: HostedRouteDefinition): string | undefined {
  return route.writeScope && !route.preserveLegacyReads ? `${route.scope} ${route.writeScope}` : route.scope;
}
