import { animeViews, group, type ToolViews } from "./tool-views.js";

const views = new Map<string, ToolViews>([
  ["anime-list", animeViews],
  ["high-signal", {
    read_brief: group("Read a daily brief or a section, or find available dates", {
      edition: "get_daily_brief", dates: "list_public_brief_dates", section: "browse_daily_brief_section",
    }),
    read_news: group("Browse archived news or open a story", { stories: "list_news", story: "get_news" }),
    investigate_signal: group("Find signals, entities and supporting evidence", {
      search: "search_signals", detail: "get_signal", daily: "get_daily_signals",
      evidence: "get_signal_evidence", entity: "get_entity",
    }),
    inspect_sources: group("Inspect source coverage and historical accuracy", {
      record: "get_track_record", accuracy: "get_source_accuracy", labels: "get_label_hit_rates",
      ledger: "get_hit_rate_ledger", coverage: "get_source_coverage", source: "browse_source",
    }),
  }],
  ["techdata", {
    explore_data: group("Find or compare records across TechData collections", {
      collections: "list_techdata_collections", search: "search_techdata", compare: "compare_techdata_records",
    }),
    explore_reddit: group("Read or export retained Reddit communities and threads", {
      communities: "browse_reddit_communities", export_communities: "export_reddit_communities",
      threads: "browse_reddit_threads", thread: "get_reddit_thread", export_capture: "export_reddit_capture",
    }),
    explore_places: group("Find, compare or export Nomad Atlas places", {
      search: "search_nomad_places", place: "get_nomad_place", compare: "compare_nomad_places", export: "export_nomad_places",
    }),
    explore_podcasts: group("Browse podcast episodes, people and claims", {
      episodes: "search_podcast_episodes", statistics: "get_podcast_collection_stats", episode: "get_podcast_episode",
      people: "search_podcast_people", person: "get_podcast_person", claims: "search_podcast_claims", claim: "get_podcast_claim",
      export_episodes: "export_podcast_episodes", export_people: "export_podcast_speakers", export_claims: "export_podcast_claims",
    }),
    explore_products: group("Browse Product Hunt or look up a product", {
      catalog: "browse_product_hunt_catalog", product: "get_product_hunt_product",
    }),
    explore_food: group("Find food products and vegetarian recipes", {
      products: "search_food_products", product: "get_food_product", export_products: "export_food_products",
      recipes: "search_vegetarian_recipes", recipe: "get_vegetarian_recipe",
    }),
    explore_papers: group("Find papers, rankings and reading paths", {
      papers: "search_public_papers", export_papers: "export_public_papers", rankings: "list_ranked_public_papers",
      paper: "get_public_paper", paths: "search_paper_reading_paths", path: "get_paper_reading_path",
      export_paths: "export_paper_reading_paths",
    }),
    explore_citations: group("Find top cited works and research authors", {
      works: "search_top_cited_works", work: "get_top_cited_work", export_works: "export_top_cited_works",
      authors: "search_top_research_authors", author: "get_top_research_author", export_authors: "export_top_research_authors",
    }),
  }],
  ["anchor", {
    read_anchor: group("Review planner days, records, progress or timer status", {
      day: "anchor_hosted_get_planner_day", record: "anchor_hosted_get_record", records: "anchor_hosted_list_records",
      analytics: "anchor_hosted_get_analytics", drift: "anchor_hosted_get_category_drift",
      quarter: "anchor_hosted_get_quarter_goal_review", review_items: "anchor_hosted_list_quarter_review_items",
      timer: "anchor_hosted_timer_status",
    }),
    anchor_status: group("Check journal access and device status", {
      journal: "get_hosted_journal_status", connection: "get_icloud_connection", execution: "get_device_execution_status",
      devices: "list_hosted_devices",
    }),
    manage_anchor_access: group("Enroll a device or revoke device or journal access", {
      enroll: "begin_hosted_device_enrollment", revoke_device: "revoke_hosted_device_access",
      revoke_journal: "revoke_hosted_journal_access",
    }),
  }],
  ["calorie", {
    calorie_status: group("Check journal and device connection status", {
      journal: "get_hosted_journal_status", connection: "get_icloud_connection", execution: "get_device_execution_status",
    }),
    read_journal: group("Read nutrition, activity, workouts, goals and journal entries", {
      nutrition: "get_daily_nutrition", nutrition_history: "get_nutrition_history", foods: "search_saved_foods",
      goals: "list_goal_cycles", schema: "get_journal_record_schema", records: "list_journal_records", record: "get_journal_record",
      metrics: "get_daily_metrics", events: "list_events", workouts: "list_workouts", workout: "get_workout",
    }),
    read_lab_results: group("Read or compare lab reports and marker history", {
      reports: "list_reports", report: "get_report", markers: "list_markers", history: "get_history", compare: "compare_reports",
    }),
    log_activity: group("Record or update a journal item, saved food, workout or daily routine", {
      create: "create_journal_record", update: "update_journal_record", food: "log_saved_food",
      workout: "save_workout", context: "set_daily_context", check_in: "set_routine_check_in",
    }),
    delete_health_data: group("Delete one specified journal entry, workout or report", {
      record: "delete_journal_record", workout: "delete_workout", report: "delete_report",
    }),
    manage_calorie_access: group("Begin device recovery or revoke hosted journal access", {
      recover: "begin_hosted_device_recovery", revoke: "revoke_hosted_journal_access",
    }),
  }],
]);

export function hostedViews(id: string) {
  return views.get(id);
}
