import { describe, expect, it } from 'vitest';
import launchdesk from '../../apps/showcase/src/data/launchdesk.json';
import financesOnline from '../../apps/showcase/src/data/launchdesk-playbooks/financesonline.com.json';
import { launchdeskRecords, listingSource } from '../../apps/showcase/src/data/launchdeskRecords';
import { GET } from '../../apps/showcase/src/pages/launchdesk/catalog.json';

describe('Launchdesk MCP catalog', () => {
  it('keeps the FinancesOnline route discoverable without promising a listing', async () => {
    const domain = 'financesonline.com';
    const url = 'https://financesonline.com/add-product/';
    const { destinations } = await GET().json();
    expect(destinations.filter((row: { domain: string }) => row.domain === domain)).toEqual([
      expect.objectContaining({ hasSubmissionRoute: true, hasPlaybook: true }),
    ]);
    expect(launchdesk.destinations.find((row) => row.domain === domain)?.submissionUrl).toBe(url);
    expect(financesOnline).toMatchObject({ grade: 'researched', zeroCostRoute: 'conditional' });
    const record = launchdeskRecords().find(({ params }) => params.domain === domain);
    if (!record?.props.destination) throw new Error('Missing FinancesOnline destination');
    const { playbook, destination } = record.props;
    expect(listingSource(playbook, destination)).toMatchObject({
      url,
      submissionNote: expect.stringContaining('free placement'),
    });
    expect(listingSource(playbook, { ...destination, submissionUrl: null })).toBeUndefined();
    expect(
      listingSource(playbook, { ...destination, submissionUrl: 'https://financesonline.com/' })
    ).toBeUndefined();
    expect(financesOnline.unknowns.join(' ')).toContain('dofollow');
  });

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
