// Source inventory only. Never loads credentials or calls a product.
import { starboardComparisonOperation } from "../dist/starboard-comparison.js";
import { techDataViewLayoutOperation } from "../dist/techdata-view-layout.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { hostedViews, hostedViewIds } from "../dist/hosted-views.js";
import { routeForActivation } from "../dist/hosted.js";
import { visibleCall } from "../dist/tool-views.js";
import { connectionInventory, gatewayRoutes } from "./connection-inventory.mjs";

const owners = JSON.parse(readFileSync(new URL("../capability-owners.json", import.meta.url), "utf8"));
const ownerSchema = z.strictObject({
  owner: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  dataClass: z.enum(["public", "personal", "sensitive", "operator"]),
});

// Exercise staged bindings as well as the base catalog, without enabling any at runtime.
export const stages = [
  "anchor-icloud-read", "anchor-icloud", "anchor-icloud-metadata", "anchor-icloud-renewal",
  "anchor-icloud-execution", "anchor-icloud-commands", "anchor-icloud-execution-jobs",
  "anchor-icloud-native-parity", "anchor-hosted-journal",
  "calorie-icloud-renewal", "calorie-icloud-execution", "calorie-icloud-execution-jobs",
  "calorie-hosted-journal",
];

function unique(set, key, context) {
  if (set.has(key)) throw new Error(`${context}: duplicate ${key}`);
  set.add(key);
}

export function checkOwners(connections, policy) {
  const seen = new Set();
  for (const {id, transport, repo} of connections) {
    const key = transport + "/" + id;
    unique(seen, key, "connection");
    if (!ownerSchema.safeParse(policy[key]).success) throw new Error(`${key}: missing or invalid owner or data class`);
    if (repo && repo !== policy[key].owner) throw new Error(`${key}: expected owner ${repo}`);
  }
  for (const key of Object.keys(policy)) if (!seen.has(key)) throw new Error(`Orphan ownership: ${key}`);
}

// Detect renamed adapter copies even when their descriptions or field order differ.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function adapterBindings(route) {
  const signatures = new Map();
  for (const [name, tool] of Object.entries(route.app.tools)) {
    const local = (route.id === "starboard" && tool.operation === starboardComparisonOperation) ||
      (route.id === "techdata" && tool.operation === techDataViewLayoutOperation);
    if (!local && !Object.hasOwn(route.app.operations, tool.operation)) throw new Error(`${route.id}/${name}: unknown operation`);
    const {title, description, inputSchema, ...binding} = tool;
    const schema = z.toJSONSchema(z.object(inputSchema), {io:"input"});
    schema.required?.sort();
    const signature = JSON.stringify(canonical([binding, schema]));
    if (signatures.has(signature)) throw new Error(`${route.id}: duplicate adapter binding ${name} and ${signatures.get(signature)}`);
    signatures.set(signature, name);
  }
  return Object.keys(route.app.tools);
}

export function routeCapabilities(route, views, dataClass) {
  const {id, audience, scope} = route;
  const isPublic = audience === "public";
  if (isPublic !== (dataClass === "public") || (!isPublic && !scope) ||
      (isPublic && (scope || route.authMode || route.writeScope))) {
    throw new Error(`${id}: audience, scopes and data class disagree`);
  }
  const expanded = routeForActivation(route, [id, ...stages]);
  const base = routeForActivation(route, []);
  const names = route.kind === "adapter" ? adapterBindings(route)
    : expanded.toolScopes ? Object.keys(expanded.toolScopes) : expanded.allowedTools;
  if (!names?.length) {
    // This prepared upstream has no declared catalog. It cannot graduate without one.
    if (id === "personal-apps" && route.productionStatus === "prepared" && !views) return [];
    throw new Error(`${id}: missing operation allowlist`);
  }
  const operations = new Set();
  for (const name of names) unique(operations, name, id);
  for (const variant of [route, base]) {
    for (const [operation, scopes] of Object.entries(variant.toolScopes ?? {})) {
      if (JSON.stringify(scopes) !== JSON.stringify(expanded.toolScopes?.[operation])) {
        throw new Error(`${id}/${operation}: inconsistent grants across activation modes`);
      }
    }
  }
  const targets = new Set();
  for (const [tool, group] of Object.entries(views ?? {})) {
    if (operations.has(tool)) throw new Error(`${id}: ${tool} shadows an existing operation`);
    if (!Object.keys(group.choices).length) throw new Error(`${id}: empty tool ${tool}`);
    for (const target of Object.values(group.choices)) {
      if (!operations.has(target)) throw new Error(`${id}/${tool}: unknown operation ${target}`);
      unique(targets, target, id);
    }
  }
  const permissions = new Map();
  return names.map(operation => {
    const scopes = expanded.toolScopes?.[operation] ?? (scope ? [scope] : []);
    const valid = isPublic ? scopes.length === 0 : scopes.includes(scope) &&
      scopes.every(s => s === scope || s === expanded.writeScope);
    if (!valid || new Set(scopes).size !== scopes.length) {
      throw new Error(`${id}/${operation}: invalid scopes`);
    }
    const call = visibleCall(views ?? {}, operation, {});
    const prior = permissions.get(call.name);
    const grant = [...scopes].sort().join("+") || "public";
    if (prior && prior !== grant) throw new Error(`${id}/${call.name}: mixed grants`);
    permissions.set(call.name, grant);
    const choice = Object.keys(call.arguments)[0];
    if (!call.name || choice === "") throw new Error(`${id}/${operation}: empty tool or choice name`);
    const source = route.kind === "adapter" ? route.app.tools[operation].operation : undefined;
    const staged = !!base.toolScopes && !Object.hasOwn(base.toolScopes, operation);
    return {operation, tool:call.name, choice, scopes, source, staged};
  });
}

export function registry() {
  const connections = Object.values(connectionInventory()).flat();
  checkOwners(connections, owners);
  const routes = new Map();
  for (const [path, route] of gatewayRoutes()) {
    if (routes.has(route.id)) throw new Error(`Duplicate gateway route ${route.id}`);
    routes.set(route.id, {path, route});
  }
  const grouped = new Set();
  for (const id of hostedViewIds()) {
    unique(grouped, id, "tool groups");
    if (!routes.has(id)) throw new Error(`Orphan tool groups: ${id}`);
  }
  return connections.map(({transport, id}) => {
    const key = transport + "/" + id;
    const entry = {key, ...owners[key]};
    if (transport !== "gateway") return entry;
    const {path, route} = routes.get(id);
    return {...entry, path, kind:route.kind, access:route.authMode ?? route.audience,
      prepared:route.productionStatus === "prepared",
      bindings:routeCapabilities(route, hostedViews(id), entry.dataClass)};
  });
}

export function contracts(entries) {
  return entries.flatMap(({key, owner, dataClass, path, access, kind, prepared, bindings}) => [
    [key, owner, dataClass, ...(bindings ? [path, kind, access, prepared ? "prepared" : "registered"] : ["external"])].join(" "),
    ...(bindings ?? []).map(({tool, choice, operation, scopes, source, staged}) =>
      [key, choice ? tool + "." + choice : tool, "->", operation, source ?? "native",
        [...scopes].sort().join("+") || "public", staged ? "gated" : "base"].join(" ")),
  ]).sort();
}

export function checkContracts(actual, reviewed) {
  const expected = new Set(reviewed);
  const current = new Set(actual);
  if (expected.size !== reviewed.length || current.size !== actual.length) throw new Error("Duplicate capability record");
  const changes = [
    ...reviewed.filter(line => !current.has(line)).map(line => "- " + line),
    ...actual.filter(line => !expected.has(line)).map(line => "+ " + line),
  ];
  if (changes.length) throw new Error("Unreviewed MCP changes. Check reuse, ownership and grants before editing capabilities.lock.\n" + changes.join("\n"));
}

// For design review only. This never issues grants or changes runtime discovery.
export function preview(entries, route, grants, includeGated = false) {
  const entry = entries.find(row => row.key === "gateway/" + route);
  if (!entry) throw new Error("Unknown gateway route " + route);
  if (!entry.bindings.length) throw new Error(entry.key + ": no source catalog");
  const known = new Set(entry.bindings.flatMap(binding => binding.scopes));
  for (const grant of grants) if (!known.has(grant)) throw new Error(entry.key + ": unknown scope " + grant);
  const tools = new Map();
  for (const {tool, choice, scopes, staged} of entry.bindings) {
    if ((staged && !includeGated) || !scopes.every(scope => grants.includes(scope))) continue;
    if (!tools.has(tool)) tools.set(tool, []);
    if (choice) tools.get(tool).push(choice);
  }
  return {route, prepared:entry.prepared, dataClass:entry.dataClass, tools:Object.fromEntries(tools)};
}
