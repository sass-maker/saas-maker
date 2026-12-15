import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

import { mcpCall } from "../dist/submission-evals.js";
import { toolResultSchema } from "../dist/contracts.js";

import { handleHostedRequest } from "../dist/worker.js";

const endpoint = "https://mcp.highsignal.app/techdata/mcp";

export async function verifyFoodSource(source = "techdata", fetchImpl = fetch) {
  assert.ok(["food", "techdata"].includes(source), "Source must be techdata or food");
  const base = source === "techdata"
    ? "https://data.highsignal.app/api/food"
    : "https://food.significanthobbies.com/api";
  const tools = [];
  async function call(name, args, path) {
    const { content, isError } = await mcpCall(fetchImpl, endpoint, tools.length + 1, name, args, { fleetQa: true });
    const result = toolResultSchema.parse(content);
    assert.ok(result.ok && !isError, name + " failed");
    assert.equal(result.tool, name);
    const via = new URL(result.provenance[0].url);
    assert.equal(via.origin + via.pathname, base + path, name + " used another source");
    if (source === "techdata") {
      assert.ok(result.sourceEvidence?.provenance?.source, name + " is missing the published source");
    }
    tools.push(name);
    return result;
  }

  const search = await call("search_food_products", { limit: 1 }, "/products");
  assert.equal(search.items?.length, 1);
  assert.ok(search.total > 0);
  const first = search.items[0];
  assert.match(first.id, /^prd_[0-9a-f]{24}$/u);
  const product = await call("get_food_product", { id: first.id }, "/products/" + first.id);
  assert.equal(product.item?.id, first.id);
  assert.equal(product.item.name, first.name);
  assert.ok(Object.hasOwn(product.item, "nutrition"));
  assert.ok(Array.isArray(product.item.sourceRecords));

  const exported = await call("export_food_products", { format: "json", page: 1, page_size: 1 }, "/products");
  const snapshot = JSON.parse(exported.item.content);
  assert.equal(snapshot.rows.length, 1);
  assert.equal(snapshot.rows[0].name, first.name);
  assert.equal(snapshot.rows[0].nutritionStatus, first.nutritionStatus);
  assert.equal(snapshot.meta.collectedAt, null);

  const args = { q: "minced soya chunks", dietary: "vegan", format: "component", proteinSource: "soy-tofu-tvp",
    indiaFit: "easy", sort: "protein", limit: 1 };
  const recipes = await call("search_vegetarian_recipes", args, "/recipes");
  assert.equal(recipes.items?.[0]?.id, "minced-soya-chunks");
  assert.ok(recipes.freshness);
  const recipe = await call("get_vegetarian_recipe", { id: recipes.items[0].id }, "/recipes");
  assert.equal(recipe.item?.id, recipes.items[0].id);
  assert.equal(recipe.item.dietary, args.dietary);
  assert.equal(recipe.item.format, args.format);
  assert.equal(recipe.item.indiaFit, args.indiaFit);
  assert.ok(recipe.item.proteinSources.includes(args.proteinSource));
  assert.ok(recipe.item.publisher);
  assert.ok(new URL(recipe.item.url).protocol === "https:");
  assert.equal(recipe.freshness, recipes.freshness);
  return { endpoint, source, tools };
}

// Test the candidate handler with the live data source before switching hosted traffic.
export async function verifyFoodCandidate(read = fetch) {
  const url = new URL("https://data.highsignal.app/api/food/health");
  url.searchParams.set("_release_probe", crypto.randomUUID());
  const response = await read(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200, "TechData Food health is unavailable");
  const health = await response.json();
  assert.ok(health.readSource === "d1" && health.sourceComplete === true && health.products > 0, "TechData direct catalog is not ready");
  return verifyFoodSource("techdata", (input, init) =>
    handleHostedRequest(new Request(input, init), read, undefined, undefined, { writeProducts: [], techdataFoodSource: true }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2).filter(arg => arg !== "--");
  assert.ok(args.length <= 1, "Expected one optional source: techdata, food, or candidate");
  console.log(JSON.stringify(args[0] === "candidate" ? await verifyFoodCandidate() : await verifyFoodSource(args[0]), null, 2));
}
