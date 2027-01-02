// A choice is a named, typed object. Exactly one branch reaches an existing
// handler. No dynamic method, product, URL, grant or credential is accepted.
type Fields = Record<string, unknown>;
type Group = { title: string; choices: Record<string, string> };
export type ToolViews = Record<string, Group>;
export function group(title: string, choices: Group["choices"]): Group {
  return { title, choices };
}

export const animeViews: ToolViews = {
  search_titles: group("Find anime or manga by filters, story, similar titles or season", {
    anime: "search_anime", manga: "search_manga", story: "semantic_search",
    similar: "get_similar_titles", season: "get_seasonal_anime", random: "get_random_anime",
  }),
  get_title: group("Look up a title, franchise or streaming availability", {
    anime: "get_anime_detail", manga: "get_manga_detail", franchise: "get_franchise", streaming: "get_streaming_links",
  }),
  explore_catalog: group("Explore catalog statistics, changes and supported filters", {
    anime_stats: "get_anime_stats", manga_stats: "get_manga_stats", updates: "get_catalog_updates",
    fields: "list_search_fields", comparisons: "list_filter_actions",
  }),
  get_library: group("Read your library, entry details, counts, tags or catalog metadata", {
    entries: "get_watchlist", entry: "get_watchlist_entry", statistics: "get_watchlist_stats",
    tags: "list_library_tags", status_counts: "list_watchlist_tags",
    anime_metadata: "get_watchlist_enriched", manga_metadata: "get_manga_watchlist_enriched",
    anime_statuses: "list_watchlist", manga_statuses: "list_manga_watchlist",
  }),
  get_schedule: group("Read your plan, release calendar and franchise changes", {
    plan: "get_schedule_items", timeline: "get_schedule_timeline", released: "get_released_sequels",
    upcoming: "get_upcoming_sequels", changes: "get_franchise_updates",
  }),
  get_recommendations: group("Discover titles or inspect saved tastes and reactions", {
    suggestions: "discover_titles", preferences: "get_user_preferences", feedback: "get_recommendation_feedback",
  }),
  update_taste_profile: group("Save preferences or record a reaction with explicit permission", {
    preferences: "update_user_preferences", reaction: "record_recommendation_feedback",
  }),
};

export function object(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function resolveChoice(views: ToolViews, name: string, args: unknown) {
  if (!Object.hasOwn(views, name)) return undefined;
  const choices = views[name]!.choices;
  if (!object(args) || Object.keys(args).length !== 1) return null;
  const key = Object.keys(args)[0]!;
  if (!Object.hasOwn(choices, key) || !object(args[key])) return null;
  return { name: choices[key]!, arguments: args[key] };
}

// Keep local schema references valid when nesting an operation under its choice.
function nestedSchema(value: unknown, key: string): unknown {
  if (Array.isArray(value)) return value.map(item => nestedSchema(item, key));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([field, child]) => [
    field, field === "$ref" && typeof child === "string" && (child === "#" || child.startsWith("#/"))
      ? "#/properties/" + key + child.slice(1) : nestedSchema(child, key),
  ]));
}

// Upstream guidance can refer to operations which are now nested options.
export function visibleInstructions(views: ToolViews, text: string) {
  const labels = new Map<string,string>();
  for (const [name, view] of Object.entries(views)) {
    for (const [key, target] of Object.entries(view.choices)) labels.set(target, name + "." + key);
  }
  return text.replace(/\b[a-z][a-z0-9_]+\b/g, word => labels.get(word) ?? word);
}

export function presentTools(views: ToolViews, tools: Fields[]): Fields[] {
  const remaining = new Map(tools.map(tool => [String(tool.name), tool]));
  const result: Fields[] = [];
  for (const [name, { title, choices }] of Object.entries(views)) {
    const properties: Fields = {};
    const members: Fields[] = [];
    for (const [key, target] of Object.entries(choices)) {
      const tool = remaining.get(target);
      if (!tool) continue;
      remaining.delete(target);
      const schema = tool.inputSchema;
      if (!object(schema) || schema.type !== "object") continue;
      members.push(tool);
      properties[key] = { ...nestedSchema(schema, key) as Fields, description: visibleInstructions(views, String(tool.description ?? tool.title ?? key)) };
    }
    if (!members.length) continue;
    const schemes = members[0]!.securitySchemes;
    if (members.some(tool => JSON.stringify(tool.securitySchemes) !== JSON.stringify(schemes))) {
      throw new Error("Cannot combine different permission requirements");
    }
    const hints = members.map(tool => object(tool.annotations) ? tool.annotations : {});
    const outputSchema = members[0]!.outputSchema;
    const sharedOutput = outputSchema && members.every(member =>
      JSON.stringify(member.outputSchema) === JSON.stringify(outputSchema));
    result.push({
      ...(sharedOutput ? {outputSchema} : {}),
      name, title, description: title + ". Supply exactly one named option with its arguments.",
      inputSchema: { type: "object", properties, additionalProperties: false, minProperties: 1, maxProperties: 1 },
      annotations: {
        readOnlyHint: hints.every(hint => hint.readOnlyHint === true),
        destructiveHint: hints.some(hint => hint.destructiveHint === true || (hint.destructiveHint !== false && hint.readOnlyHint !== true)),
        openWorldHint: hints.some(hint => hint.openWorldHint !== false),
        idempotentHint: hints.every(hint => hint.idempotentHint === true),
      },
      ...(schemes ? { securitySchemes: schemes, _meta: { securitySchemes: schemes } } : {}),
    });
  }
  for (const tool of remaining.values()) {
    result.push(typeof tool.description === "string"
      ? { ...tool, description: visibleInstructions(views, tool.description) }
      : tool);
  }
  return result;
}

export function resolveMessage(views: ToolViews, message: unknown) {
  if (!object(message) || message.method !== "tools/call" || !object(message.params) ||
      typeof message.params.name !== "string") return undefined;
  const choice = resolveChoice(views, message.params.name, message.params.arguments);
  if (!choice) return choice;
  return { ...message, params: { ...message.params, ...choice } };
}

export function visibleCall(views: ToolViews, name: string, args: unknown) {
  for (const [tool, {choices}] of Object.entries(views)) {
    for (const [key, target] of Object.entries(choices)) {
      if (target === name) return {name:tool, arguments:{[key]:args}};
    }
  }
  return {name, arguments:args};
}
