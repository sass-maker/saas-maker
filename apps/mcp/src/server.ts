import { pathsResult } from "./paths.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import {
  APP_DEFINITIONS,
  normalizeToolResult,
  withTechDataFoodSource,
  type AppDefinition,
  type AppId,
} from "./apps.js";
import { toolResultSchema, type ToolResult } from "./contracts.js";
import { asConnectionError } from "./errors.js";
import { ReadClient } from "./http.js";
import { compareStarboardRepositories, starboardComparisonOperation } from "./starboard-comparison.js";
import {
  prepareTechDataViewLayout,
  techDataViewLayoutInput,
  techDataViewLayoutOperation,
} from "./techdata-view-layout.js";

function failure(app: AppDefinition, tool: string, error: unknown): ToolResult {
  const mapped = asConnectionError(error);
  return {
    schemaVersion: "1",
    ok: false,
    app: app.name,
    tool,
    generatedAt: new Date().toISOString(),
    retrievalMode: "error",
    hasMore: false,
    truncated: false,
    provenance: [],
    error: { code: mapped.code, message: mapped.message, retryable: mapped.retryable },
  };
}

export interface ServerBuildOptions {
  fetchImpl?: typeof fetch;
  token?: string;
  baseUrl?: string;
  readProcessEnvironment?: boolean;
  techdataFoodSource?: boolean;
  securitySchemes?: readonly ToolSecurityScheme[];
  validateTokenPrefix?: boolean;
  onToolSuccess?: (toolName: string) => void;
}

export type ToolSecurityScheme =
  | { type: "noauth" }
  | { type: "oauth2"; scopes: readonly string[] };

export function buildServerForApp(
  app: AppDefinition,
  options: ServerBuildOptions = {},
): McpServer {
  const readProcessEnvironment = options.readProcessEnvironment ?? true;
  const environmentToken =
    readProcessEnvironment && app.tokenEnv ? process.env[app.tokenEnv]?.trim() : undefined;
  const environmentBaseUrl =
    readProcessEnvironment ? process.env[app.baseUrlEnv]?.trim() : undefined;
  const baseOverride = options.baseUrl?.trim() || environmentBaseUrl;
  // Existing raw Food overrides always retain their original URL and response contract.
  if (app.id === "techdata" && !baseOverride &&
      (options.techdataFoodSource ?? (readProcessEnvironment && process.env.TECHDATA_FOOD_SOURCE === "techdata"))) {
    app = withTechDataFoodSource(app);
  }
  const token = options.token?.trim() || environmentToken;
  const client = new ReadClient(app.operations, {
    baseUrl: baseOverride || app.baseUrl,
    ...(token ? { token } : {}),
    ...(app.tokenPrefix && options.validateTokenPrefix !== false
      ? { tokenPrefix: app.tokenPrefix }
      : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  const server = new McpServer(
    { name: app.serverName, version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: app.instructions },
  );

  for (const [toolName, tool] of Object.entries(app.tools)) {
    const preparesViewLink = app.id === "techdata" && tool.operation === techDataViewLayoutOperation;
    server.registerTool(
      toolName,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: preparesViewLink ? techDataViewLayoutInput : tool.inputSchema,
        outputSchema: toolResultSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: tool.mode !== "owner-api" && !preparesViewLink,
        },
        _meta: {
          securitySchemes: options.securitySchemes ?? [{ type: "noauth" }],
        },
      },
      async (args: Record<string, unknown>) => {
        try {
          const normalized = app.id === "paths"
            ? await pathsResult(toolName, args, (op, input) => client.callWithMetadata(op, input))
            : preparesViewLink
            ? prepareTechDataViewLayout(args)
            : app.id === "starboard" && tool.operation === starboardComparisonOperation
            ? await compareStarboardRepositories(
              args.repository_ids as number[],
              (id) => client.callWithMetadata("repository", { id }),
            )
            : await client.callWithMetadata(tool.operation, args).then((response) =>
              normalizeToolResult({ app, toolName, tool, args, ...response })
            );
          const result = toolResultSchema.parse(normalized);
          const count = result.items?.length;
          if (result.ok) {
            try {
              options.onToolSuccess?.(toolName);
            } catch {
              // Observing a tool call must never change its result.
            }
          }
          return {
            content: [
              {
                type: "text" as const,
                text:
                  app.id === "paths" ? JSON.stringify(result) : count === undefined
                    ? `${app.name}: retrieved ${tool.title.toLocaleLowerCase()}.`
                    : `${app.name}: returned ${count} bounded result${count === 1 ? "" : "s"}.`,
              },
            ],
            structuredContent: result,
          };
        } catch (error) {
          const result = toolResultSchema.parse(failure(app, toolName, error));
          return {
            isError: true,
            content: [{ type: "text" as const, text: result.error!.message }],
            structuredContent: result,
          };
        }
      },
    );
  }

  return server;
}

export function buildServer(appId: AppId, fetchImpl?: typeof fetch): McpServer {
  return buildServerForApp(APP_DEFINITIONS[appId], {
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export async function runServer(appId: AppId): Promise<void> {
  const server = buildServer(appId);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
