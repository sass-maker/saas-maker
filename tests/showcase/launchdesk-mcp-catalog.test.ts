import { describe, expect, it } from 'vitest';
import launchdesk from '../../apps/showcase/src/data/launchdesk.json';
import { GET } from '../../apps/showcase/src/pages/launchdesk/catalog.json';

describe('Launchdesk MCP catalog', () => {
  it('publishes exactly the visible rows with source links and a bounded payload', async () => {
    const response = GET();
    expect(response.status).toBe(200);
    const text = await response.text();
    const body = JSON.parse(text);
    const visible = launchdesk.destinations.filter((row) => !row.quarantined);
    expect(body.freshness).toBe(launchdesk.snapshot);
    expect(body.destinations.map((row: { domain: string }) => row.domain)).toEqual(
      visible.map((row) => row.domain)
    );
    expect(
      body.destinations.find((row: { domain: string }) => row.domain === '10words.io')
    ).toEqual(
      expect.objectContaining({
        hasPlaybook: true,
        canonicalUrl: 'https://sassmaker.com/launchdesk/10words.io',
      })
    );
    expect(body.destinations.every((row: object) => !('claims' in row))).toBe(true);
    expect(new TextEncoder().encode(text).length).toBeLessThan(1_000_000);
  });
});
