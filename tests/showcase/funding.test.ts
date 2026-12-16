import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  FUNDING,
  FUNDING_DOCS,
  FUNDING_FIELD_GROUPS,
  FUNDING_PROGRAMS,
  FUNDING_VIEW_ORDER,
  FUNDING_VIEWS,
  field,
} from '../../apps/showcase/src/data/funding';
import { PUBLIC_ROUTES } from '../../apps/showcase/src/data/publicRoutes';
import { SEARCH_INDEX } from '../../apps/showcase/src/data/searchIndex';
import { GET as getProgram } from '../../apps/showcase/src/pages/funding/[slug].json';
import { GET } from '../../apps/showcase/src/pages/funding.json';

const programSlugs = new Set(FUNDING_PROGRAMS.map((program) => program.slug));

async function readShowcase(relativePath: string) {
  return readFile(new URL(`../../apps/showcase/${relativePath}`, import.meta.url), 'utf8');
}

describe('SaaS Maker funding directory', () => {
  it('exports the schema needed to interpret every program field', async () => {
    const response = await GET({} as Parameters<typeof GET>[0]);
    const exported = await response.json();
    expect(exported.count).toBe(exported.programs.length);
    for (const program of exported.programs) {
      for (const key of Object.keys(program.fields)) {
        expect(exported.schema[key]?.name, `${program.slug}: ${key}`).toBeTruthy();
      }
    }
  });

  it('keeps the Start tier credit cap, eligibility and application links in both exports', async () => {
    const slug = 'google-for-startups-cloud-program-start-tier';
    const response = await GET({} as Parameters<typeof GET>[0]);
    const directory = await response.json();
    const record = directory.programs.find((item: { slug: string }) => item.slug === slug);
    const detail = await getProgram({ params: { slug } } as Parameters<typeof getProgram>[0]);
    const { fields, application } = await detail.json();
    const terms = fields['Investment Terms'];
    expect(terms).toBe(field(record, 'Investment Terms'));
    expect(terms).toMatch(/Up to \$2,000.*one year.*24 months.*MVP.*beyond the trial/);
    expect(fields['Official URL']).toBe('https://cloud.google.com/startup/benefits');
    expect(fields['Application Timing Notes']).toContain('18-character');
    expect(application).toEqual(record.application);
    expect(application).toMatchObject({
      url: 'https://cloud.google.com/startup/apply',
      faqUrl: 'https://cloud.google.com/startup/faq',
      label: expect.stringContaining('sign-in required'),
    });
    const path = `/funding/${slug}`;
    const route = PUBLIC_ROUTES.find((entry) => entry.path === path);
    expect(route?.description).toBe(terms);
    for (const url of [fields['Official URL'], application.url, application.faqUrl]) {
      expect(route?.markdown).toContain(`](${url})`);
    }
    expect(SEARCH_INDEX.find((entry) => entry.url === path)?.title).toBe(application.title);
  });

  it('imports the complete program set with unique, routable slugs', () => {
    expect(FUNDING_PROGRAMS).toHaveLength(FUNDING.programs.length);
    expect(programSlugs.size).toBe(FUNDING_PROGRAMS.length);
    for (const program of FUNDING_PROGRAMS) {
      expect(program.name).toBeTruthy();
      expect(program.slug).toMatch(/^[a-z0-9-]+$/);
      expect(field(program, 'Category')).toBeTruthy();
    }
  });

  it('reproduces the workspace decision views faithfully', () => {
    expect(FUNDING_VIEWS).toHaveLength(16);
    const labels = FUNDING_VIEWS.map((view) => view.label);
    expect(labels).toContain('Current Shortlist');
    expect(labels).toContain('Archive, Dead & Unresolved');
    for (const view of FUNDING_VIEWS) {
      expect(FUNDING_VIEW_ORDER[view.key]).toHaveLength(view.slugs.length);
      for (const slug of view.slugs) expect(programSlugs.has(slug)).toBe(true);
    }
    // Union of all views must cover every program — nothing orphaned.
    const covered = new Set(FUNDING_VIEWS.flatMap((view) => view.slugs));
    expect(covered.size).toBe(FUNDING_PROGRAMS.length);
  });

  it('groups every schema field into a detail-page pane or the header', () => {
    const headerFields = new Set(['Program', 'Organization', 'Official URL', 'Category']);
    const grouped = new Set(FUNDING_FIELD_GROUPS.flatMap((group) => group.fields));
    const schemaNames = Object.values(FUNDING.schema).map((prop) => prop.name);
    for (const name of schemaNames) {
      expect(grouped.has(name) || headerFields.has(name), `ungrouped field: ${name}`).toBe(true);
    }
  });

  it('keeps private contact data and internal Notion references out of the public export', () => {
    const serialized = JSON.stringify(FUNDING.programs);
    expect(serialized).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(serialized).not.toMatch(/notion\.com/);
    expect(serialized).not.toMatch(/notion\.so/);
  });

  it('registers the directory, docs, and records as public routes with markdown', () => {
    const paths = PUBLIC_ROUTES.map((route) => route.path);
    expect(paths).toContain('/funding');
    for (const doc of FUNDING_DOCS) {
      expect(paths).toContain(`/funding/docs/${doc.slug}`);
      const route = PUBLIC_ROUTES.find((entry) => entry.path === `/funding/docs/${doc.slug}`);
      expect(route?.markdown.length).toBeGreaterThan(500);
    }
  });

  it('ships markdown mirrors for every funding doc', async () => {
    for (const doc of FUNDING_DOCS) {
      const md = await readShowcase(`src/data/funding-docs/${doc.slug}.md`);
      expect(md.length).toBeGreaterThan(500);
      expect(md).not.toMatch(/notion\.so|app\.notion\.com/);
    }
  });
});
