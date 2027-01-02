import { directEndpoints } from "../dist/connections.js";
import { FLEET_OWNER_MCP_RESOURCE, HOSTED_ROUTES, requestHostedRoute } from "../dist/hosted.js";
import { localTargets } from "./local-qualification.mjs";

// Group by product without combining authorization boundaries or inferring live status.
export function gatewayRoutes() {
  const owner = new URL(FLEET_OWNER_MCP_RESOURCE);
  return [...Object.entries(HOSTED_ROUTES), [owner.pathname, requestHostedRoute(owner, true)]];
}

export function connectionInventory() {
  const products = new Map();
  function add(product, connection) {
    if (!products.has(product)) products.set(product, []);
    products.get(product).push(connection);
  }
  const routes = gatewayRoutes();
  const productByRoute = new Map([["anime-list-public", "anime-list"], ["fleet-owner", "app-health"]]);
  for (const [path, route] of routes) {
    const product = productByRoute.get(route.id) ?? route.id;
    const urls = route.hosts.map(host => `https://${host}${path}`);
    const endpoint = urls.includes(route.oauthAudience) ? route.oauthAudience : urls[0];
    add(product, {
      id: route.id,
      transport: "gateway",
      implementation: route.kind,
      access: route.authMode ?? route.audience,
      prepared: route.productionStatus === "prepared",
      endpoint: route.endpointWithheld ? null : endpoint,
    });
  }
  for (const [product, endpoint] of Object.entries(directEndpoints)) {
    add(product, { id: product, transport: "direct", endpoint });
  }
  for (const { projectId, repo, workflow } of localTargets) {
    add(projectId, { id: projectId, transport: "local", repo, workflow });
  }
  return Object.fromEntries([...products].sort(([a], [b]) => a.localeCompare(b)));
}
