import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { GET as agentCatalog } from '../../apps/showcase/src/pages/api/ai';
import { GET as mcpCatalog } from '../../apps/showcase/src/pages/mcp-catalog.json';
import { GET as home } from '../../apps/showcase/src/pages/index.md';

const samplePath = '/evidence/feature-verification-anime-list-2026-10-02.md';
const sampleUrl = `https://sassmaker.com${samplePath}`;

it('exposes the pilot terms and the Anime List replay through existing public surfaces', async () => {
  const { surfaces } = await mcpCatalog().json();
  expect(surfaces).toEqual((await agentCatalog().json()).surfaces);
  const results = (query: string) =>
    surfaces.filter((row: object) => JSON.stringify(row).toLowerCase().includes(query));
  const offer = expect.objectContaining({
    url: 'https://sassmaker.com/#commission-title',
    md: 'https://sassmaker.com/index.md',
    description: expect.stringContaining('$500 USD'),
  });
  const sample = expect.objectContaining({
    url: sampleUrl,
    md: sampleUrl,
    description: expect.stringMatching(/replay.*existing.*repair/i),
  });
  expect(results('feature verification')).toEqual(expect.arrayContaining([offer, sample]));
  expect(results('anime-list')).toContainEqual(sample);
  const terms = results('feature verification').find((row: { url: string }) =>
    row.url.endsWith('#commission-title')
  ).description;
  const markdown = await home().text();
  for (const phrase of [
    '$250 to start and $250 on delivery',
    'three working days',
    'scope and runnable setup',
    'Fixes are separately scoped',
  ]) {
    expect(terms).toContain(phrase);
    expect(markdown).toContain(phrase);
  }
  expect(markdown).toContain(sampleUrl);
  const evidence = await readFile(
    new URL(`../../apps/showcase/public${samplePath}`, import.meta.url),
    'utf8'
  );
  expect(evidence).toContain('replay of an existing repair');
  expect(evidence).toContain('not a customer engagement');

  const pilot = await readFile(
    new URL('../../apps/showcase/src/components/Commission.astro', import.meta.url),
    'utf8'
  );
  expect(pilot).toContain(samplePath);
  const headline = 'Verify one AI-built feature before release.';
  const sampleLabel = 'Read a sample report';
  expect(pilot).toContain(headline);
  expect(pilot).toContain(sampleLabel);
  expect(results(headline.toLowerCase())).toContainEqual(offer);
  expect(results(sampleLabel.toLowerCase())).toContainEqual(sample);
  expect(terms).toContain('team@sassmaker.com');
  expect(terms).toContain('Leave out code, credentials and customer data');
  const proof = [...evidence.matchAll(/\]\((https:\/\/github.com\/[^)]+)\)/g)];
  expect(proof).toHaveLength(2);
  for (const [, url] of proof) expect(pilot).toContain(url);
  const candidate = evidence.match(/^\| Candidate `([a-f0-9]{40})`/m)?.[1];
  expect(candidate).toBeDefined();
  expect(evidence).toContain(`git fetch --no-tags origin ${candidate}`);
  expect(evidence).toContain(`/blob/${candidate}/src/pagesMiddleware.test.ts`);
  const resultsTable = [...evidence.matchAll(/^\| (?:Base|Candidate) `[^`]+` \| (\d+) \| (\d+)/gm)];
  expect(resultsTable).toHaveLength(2);
  for (const [, passed, failed] of resultsTable) {
    expect(pilot).toContain(`${passed}/${Number(passed) + Number(failed)}`);
  }
});
