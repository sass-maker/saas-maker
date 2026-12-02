import launchdesk from '../../data/launchdesk.json';

const playbooks = new Set(
  Object.keys(import.meta.glob('../../data/launchdesk-playbooks/*.json')).map((path) =>
    path.slice(path.lastIndexOf('/') + 1, -'.json'.length)
  )
);

export const prerender = true;

export function GET() {
  const destinations = launchdesk.destinations
    .filter((row) => !row.quarantined)
    .map((row) => ({
      name: row.name,
      domain: row.domain,
      category: row.category,
      type: row.type,
      pricing: row.pricing,
      link: row.link,
      dr: row.dr,
      retrieved: row.retrieved,
      measured: row.measured,
      sourceUrl: row.sourceUrl,
      hasSubmissionRoute: Boolean(row.submissionUrl),
      hasPlaybook: playbooks.has(row.domain),
      canonicalUrl: `https://sassmaker.com/launchdesk/${encodeURIComponent(row.domain)}`,
    }));
  return Response.json(
    { freshness: launchdesk.snapshot, destinations },
    { headers: { 'Cache-Control': 'public, max-age=3600' } }
  );
}
