import { animeViews, group, type ToolViews } from "./tool-views.js";

const definitions: [string, ToolViews][] = [
  ["anime-list", animeViews],
  ["swe-interview-prep", {
    review_learning: group("Check today's priority, progress, profile or assessment history", {
      priority: "get_daily_learning_priority", progress: "get_learning_progress",
      check: "get_current_learning_check", baseline: "get_initial_assessment_plan",
      attempts: "get_recent_attempts", profile: "get_learning_profile", knowledge: "get_knowledge_state",
      assessments: "get_assessment_history",
    }),
    explore_curriculum: group("Find lessons, roadmaps, resources and curriculum gaps", {
      search: "search_curriculum", lesson: "get_curriculum_item", roadmaps: "list_learning_roadmaps",
      resource: "get_learning_resource", resources: "list_learning_resources", gaps: "list_curriculum_gaps",
    }),
    read_coursework: group("Read courses, learning sessions and study history", {
      course: "get_course", courses: "list_courses", session: "get_learning_session", history: "get_learning_history",
    }),
    explore_practice: group("Browse system design cases, scale tools and Software Wars", {
      status: "get_software_wars_status", leaderboard: "get_software_wars_leaderboard",
      scale: "browse_scale_toolkit", cases: "search_system_design_cases", detail: "get_system_design_case",
    }),
    plan_learning: group("Update the learning profile, priority or a course", {
      profile: "update_learning_profile", priority: "override_daily_learning_priority",
      create_course: "create_course", edit_course: "update_course",
    }),
    record_study: group("Start, update or complete a learning session or submit an assessment", {
      start: "start_learning_session", update: "update_learning_session", complete: "complete_learning_session",
      assessment: "submit_assessment",
    }),
    maintain_curriculum: group("Save learning resources or report and update curriculum gaps", {
      save_resource: "save_learning_resource", edit_resource: "update_learning_resource",
      report_gap: "report_curriculum_gap", edit_gap: "update_curriculum_gap",
    }),
  }],
  ["starboard", {
    find_repositories: group("Search repositories, find related projects or check catalog updates", {
      search: "search_repositories", related: "get_related_repositories", updates: "list_catalog_updates",
    }),
    inspect_repositories: group("Inspect, preview or compare public projects", {
      detail: "get_repository", preview: "preview_project", compare: "compare_repositories",
    }),
    explore_adoption: group("Inspect tool adoption or list repositories using a tool", {
      evidence: "inspect_tool_adoption", repositories: "list_repositories_using_tool",
    }),
  }],
  ["significant-hobbies", {
    explore_hobbies: group("Find hobbies or open one by ID", { search: "search_hobbies", detail: "get_hobby" }),
    explore_experiences: group("Find experiences or open one by ID", { search: "search_experiences", detail: "get_experience", collection: "get_experience_collection", article: "get_public_journal_article" }),
    explore_timelines: group("Find public timelines or open one by ID", {
      search: "search_public_timelines", detail: "get_public_timeline",
    }),
  }],
  ["saas-maker", {
    explore_funding: group("Find public funding programs or read a program", {
      search: "search_public_funding_programs", detail: "get_public_funding_program",
    }),
    explore_launchdesk: group("Find launch destinations or read a listing", {
      search: "search_public_launchdesk_destinations", detail: "get_public_launchdesk_destination",
    }),
    explore_studio: group("Read public products, surfaces and published learnings", {
      search: "search_public_products", product: "get_public_product",
      surfaces: "list_public_surfaces", learnings: "list_public_learnings",
    }),
  }],
  ["paths", {
    explore_lives: group("Find or open a public biography", {
      search: "search_lives", detail: "get_life", random: "random_life",
    }),
    analyze_lives: group("Compare biographies or count patterns across the archive", {
      compare: "compare_lives", patterns: "find_patterns",
    }),
  }],
  ["setline", {
    read_training_plan: group("Review the training programme or workout templates", {
      programme: "get_training_programme", templates: "list_workout_templates",
    }),
    review_workouts: group("Read workout history, a session or progress", {
      history: "list_workout_history", session: "get_workout_session", progress: "get_progress_summary",
    }),
  }],
  ["research-papers", {
    browse_paper_rankings: group("Read published hot or sleeper paper rankings", {
      hot: "list_hot_papers", sleepers: "list_sleepers",
    }),
  }],
  ["anime-list-public", {
    search_titles: group("Search the public anime or manga catalog or pick a random anime", {
      anime: "search_anime", manga: "search_manga", random: "get_random_anime",
    }),
    get_title: group("Look up a public anime or manga title", {
      anime: "get_anime_detail", manga: "get_manga_detail",
    }),
  }],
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
];

const views = new Map(definitions);
export function hostedViewIds() {
  return definitions.map(([id]) => id);
}

export function hostedViews(id: string) {
  return views.get(id);
}
