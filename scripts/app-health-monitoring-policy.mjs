import { isIP } from 'node:net';

export function appHealthMonitoringManifests(
  catalog,
  catalogPath = 'app-health/local/fleet-owner/catalog/projects.json'
) {
  const projects = [];
  const journeys = [];
  const identities = new Set();
  for (const project of catalog.projects) {
    if (project.lifecycle?.portfolioStatus !== 'active') continue;
    const id = project.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || identities.has(id))
      throw new Error(`Invalid or duplicate monitoring project: ${id}`);
    identities.add(id);
    const policy = project.systems?.probe;
    if (!policy) throw new Error(`Missing monitoring policy: ${id}`);
    if (
      Object.keys(policy).some(
        (key) => !['journeys', 'coverageReason', 'scope', 'absent'].includes(key)
      )
    )
      throw new Error(`Unknown monitoring policy field: ${id}`);
    const names = new Set();
    if (policy.absent !== undefined) {
      if (!['local', 'private'].includes(policy.scope) || !policy.absent.trim())
        throw new Error(`Monitoring exemption needs local/private scope and reason: ${id}`);
      if (policy.journeys !== undefined)
        throw new Error(`Monitoring exemption cannot also declare public journeys: ${id}`);
    } else {
      if (policy.scope !== undefined && policy.scope !== 'public')
        throw new Error(`Local/private monitoring requires an explicit exemption: ${id}`);
      if (!Array.isArray(policy.journeys) || !policy.journeys.length || policy.journeys.length > 10)
        throw new Error(`Monitoring needs one to ten public journeys: ${id}`);
      for (const journey of policy.journeys) {
        if (
          typeof journey.journey !== 'string' ||
          !/^[a-z0-9][a-z0-9-]{0,63}$/.test(journey.journey) ||
          names.has(journey.journey)
        )
          throw new Error(`Invalid or duplicate monitoring journey: ${id}`);
        const allowed = ['journey', 'url', 'budget_ms', 'timeout_ms', 'warm_check', 'expect'];
        if (Object.keys(journey).some((key) => !allowed.includes(key)))
          throw new Error(`Monitoring journeys must be credential-free GET requests: ${id}`);
        if (typeof journey.url !== 'string')
          throw new Error(`Monitoring URL must be a string: ${id}`);
        const url = new URL(journey.url);
        const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
        if (
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          isIP(hostname) ||
          !hostname.includes('.') ||
          /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa|localdomain|test|corp)$/.test(
            hostname
          )
        )
          throw new Error(`Monitoring journey needs a public HTTPS hostname: ${id}`);
        names.add(journey.journey);
        journeys.push({ project: id, ...journey });
      }
    }
    projects.push({
      catalog_id: id,
      name: project.identity?.publicName ?? project.name,
      scope: policy.absent === undefined ? 'public' : policy.scope,
      reason:
        policy.absent === undefined
          ? (policy.coverageReason ?? null)
          : policy.scope === 'local'
            ? 'Local-only service; public synthetic checks do not measure this project.'
            : 'Private service; hosted telemetry and public synthetic checks are disabled.',
      journeys: [...names],
    });
  }
  if (!projects.length || projects.length > 60)
    throw new Error('Monitoring roster must contain one to sixty active projects');
  if (journeys.length > 200) throw new Error('Monitoring supports at most 200 public journeys');
  const order = new Map(
    (catalog.systems?.probeJourneys?.order ?? []).map((id, index) => [id, index])
  );
  journeys.sort(
    (a, b) =>
      (order.get(a.project) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(b.project) ?? Number.MAX_SAFE_INTEGER)
  );
  return {
    coverage: { schema_version: 1, projects },
    probes: {
      schema_version: 1,
      generated_from: `${catalogPath} projects[].systems.probe (pnpm catalog:sync)`,
      purpose: catalog.systems?.probeJourneys?.purpose,
      source_issue: catalog.systems?.probeJourneys?.sourceIssue,
      journeys,
    },
  };
}
