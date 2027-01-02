// Product endpoints checked directly by the monitor, outside gateway routing.
export const directEndpoints = {
  "saas-maker": "https://sassmaker.com/mcp",
  rolepatch: "https://rolepatch.com/api/mcp",
  "high-signal": "https://api.highsignal.app/mcp",
  "domain-inbox": "https://mail.significanthobbies.com/mcp",
  "app-health": "https://health.sassmaker.com/v1/mcp",
} as const;
