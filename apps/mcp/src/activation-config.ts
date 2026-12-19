import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";

export function configuredWriteProducts(): string[] {
  const configuration = unstable_readConfig(
    { config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)) },
    { hideWarnings: true },
  );
  const value = configuration.vars.MCP_ENABLED_WRITE_PRODUCTS;
  return typeof value === "string" ? value.split(",").map((id) => id.trim()).filter(Boolean) : [];
}
