import { readFileSync } from "node:fs";

export function configuredWriteProducts(): string[] {
  const configuration = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")) as {
    vars?: { MCP_ENABLED_WRITE_PRODUCTS?: string };
  };
  return configuration.vars?.MCP_ENABLED_WRITE_PRODUCTS?.split(",").map((id) => id.trim()).filter(Boolean) ?? [];
}
