export const FLEET_QA_HEADER = "X-Fleet-QA";

const techDataEventByTool = {
  list_techdata_collections: "techdata.collections_list_succeeded",
  search_techdata: "techdata.search_succeeded",
  search_nomad_places: "nomad.places_search_succeeded",
  get_nomad_place: "nomad.place_lookup_succeeded",
  compare_nomad_places: "nomad.comparison_succeeded",
  search_podcast_episodes: "podcasts.episodes_search_succeeded",
  get_podcast_episode: "podcasts.episode_lookup_succeeded",
  get_podcast_collection_stats: "podcasts.collection_stats_read_succeeded",
  search_podcast_people: "podcasts.people_search_succeeded",
  get_podcast_person: "podcasts.person_lookup_succeeded",
  get_product_hunt_product: "product_hunt.published_product_lookup_succeeded",
  browse_product_hunt_catalog: "product_hunt.catalog_browse_succeeded",
  search_full_product_hunt: "product_hunt.indexed_search_succeeded",
  get_full_product_hunt_record: "product_hunt.indexed_product_lookup_succeeded",
  export_full_product_hunt_page: "product_hunt.indexed_export_page_succeeded",
  search_food_products: "food.products_search_succeeded",
  export_food_products: "food.products_export_succeeded",
  get_food_product: "food.product_lookup_succeeded",
  search_vegetarian_recipes: "food.recipes_search_succeeded",
  get_vegetarian_recipe: "food.recipe_lookup_succeeded",
  search_public_papers: "papers.search_succeeded",
  list_ranked_public_papers: "papers.ranking_read_succeeded",
  get_public_paper: "papers.lookup_succeeded",
  search_paper_reading_paths: "papers.reading_paths_search_succeeded",
  get_paper_reading_path: "papers.reading_path_lookup_succeeded",
  search_top_cited_works: "papers.cited_works_search_succeeded",
  search_top_research_authors: "papers.authors_search_succeeded",
  search_podcast_claims: "podcasts.claims_search_succeeded",
  get_podcast_claim: "podcasts.claim_lookup_succeeded",
} as const;

type TechDataTool = keyof typeof techDataEventByTool;
export type TechDataUsageEvent = typeof techDataEventByTool[TechDataTool];

export function techDataEventForTool(tool: string): TechDataUsageEvent | undefined {
  return Object.hasOwn(techDataEventByTool, tool) ? techDataEventByTool[tool as TechDataTool] : undefined;
}
