import { SUBMISSION_KITS } from '../../apps/showcase/src/data/submissionKits';
import { GET as getSubmissionKits } from '../../apps/showcase/src/pages/submission-kits.json';
import {
  getStaticPaths as kitPaths,
  GET as getKit,
} from '../../apps/showcase/src/pages/p/[id]/submission.json';
import { GET as getBrief } from '../../apps/showcase/src/pages/p/[id]/brief.txt';
import { DIRECTORY_PROJECTS } from '../../apps/showcase/src/data/directory';
import { PUBLIC_ROUTES } from '../../apps/showcase/src/data/publicRoutes';
import { GET as getHome } from '../../apps/showcase/src/pages/index.md';
import { GET as getCatalog } from '../../apps/showcase/src/pages/api/ai';
import { GET as getLlms } from '../../apps/showcase/src/pages/llms.txt';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { GET as getAIChatFooterScript } from '../../apps/showcase/src/pages/ai-chat-footer.js';

async function readShowcase(relativePath: string) {
  return readFile(new URL(`../../apps/showcase/${relativePath}`, import.meta.url), 'utf8');
}

describe('SaaS Maker public source boundary', () => {
  it('documents the published feedback widget separately from the hosted inbox', async () => {
    const markdown = await getHome().text();
    const catalog = await getCatalog().json();
    const docs = catalog.externalResources.find(
      (item: { id: string }) => item.id === 'feedback-package'
    );
    expect(docs.url).toBe('https://www.npmjs.com/package/@saas-maker/feedback');
    expect(docs.description).toMatch(/0\.4\.0.*onSubmit.*ingestionUrl/);
    expect(markdown).toContain('pnpm add @saas-maker/feedback@0.4.0');
    expect(markdown).toContain('does not accept a projectKey');
    const example = markdown.split('```tsx')[1]?.split('```')[0];
    expect(example).toContain('@saas-maker/feedback/dist/index.css');
    expect(example).toContain('onSubmit=');
    expect(example).not.toMatch(/projectKey|ingestionUrl|fetch\(/);
  });

  it('serves the backend-free AI footer loader cross-origin', async () => {
    const response = getAIChatFooterScript();
    const source = await response.text();

    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(source).toMatch(/AI_CHAT_FOOTER_TAG = ["']ai-chat-footer["']/);
    expect(source).toMatch(/registerAIChatFooter\(\)/);
    expect(source).toMatch(/Explore .+ with AI/);
    expect(source).toMatch(/createProviderLogo/);
    expect(source).toMatch(/dataset\.aiProvider/);
    expect(source).toMatch(/link\.title = PROVIDER_NAMES/);
    expect(source).not.toMatch(/createTextNode\(providerName\)/);
    expect(source.match(/data:image\/jpeg;base64,/g)).toHaveLength(5);
    expect(source).toMatch(/document\.createElement\(["']img["']\)/);
    expect(source).not.toMatch(/createProviderIcon|CHATGPT_SEGMENT|provider-color/);
    expect(source).toMatch(/strip\.setAttribute\('layout', 'studio'\)/);
    expect(source).toMatch(/footer\.setAttribute\('layout', 'question'\)/);
    expect(source).toMatch(/customElements\.define\('fleet-footer-extension'/);
    expect(source).toMatch(/strip\.setAttribute\('integrated'/);
    expect(source).toMatch(/footer\.slot = 'ai'/);
    expect(source).toMatch(/strip\.slot = 'projects'/);
    expect(source).toMatch(/mountFeedback\(catalogId, extension\)/);
    expect(source).toMatch(/script\.dataset\.feedback === 'false'/);
    expect(source).toMatch(/feedback-launcher\.js/);
    expect(source).toMatch(/data-feedback-widget/);
    expect(source).toMatch(/new MutationObserver/);
    expect(source).toMatch(/launcher\.addEventListener\('click'/);
    expect(source).toMatch(/openSharedFooterFeedback/);
    expect(source).toMatch(/launcher\.setAttribute\('aria-busy', 'true'\)/);
    expect(source).toMatch(/launcher\.removeAttribute\('aria-busy'\)/);
    expect(source).not.toMatch(/launcher\.disabled\s*=/);
    expect(source).toMatch(/AUTO_CAPTURE_KINDS\[catalogId\]/);
    expect(source).not.toMatch(/strip\.remove\(\)/);
    expect(source).not.toMatch(/analytics|localStorage|Authorization/i);
    expect(source.includes('/v1/capture-config/')).toBe(false);
    expect(source).not.toMatch(/^\s*(?:import|export)\s/m);
    expect(() => new Function(source)).not.toThrow();
  });

  it('embeds feedback config independently of newsletter policy without API lookups', async () => {
    const source = await readShowcase('src/pages/ai-chat-footer.js.ts');
    const lookup = source.indexOf('mountFeedback(catalogId, extension)');
    const newsletterGate = source.indexOf("script.dataset.capture === 'false' || !captureKind");
    expect(lookup).toBeGreaterThanOrEqual(0);
    expect(newsletterGate).toBeGreaterThan(lookup);
    expect(source).toMatch(/const CAPTURE_CONFIGS =/);
    expect(source.includes('/v1/capture-config/')).toBe(false);
    expect(source.includes('api.sassmaker.com')).toBe(false);
    expect(source).toMatch(/window\.location\.origin \+ window\.location\.pathname/);
  });

  it('exposes the canonical standalone source without exposing Fleet', async () => {
    const [
      links,
      registrySource,
      projectsSource,
      routesSource,
      navSource,
      iconSource,
      redirects,
      catalog,
    ] = await Promise.all([
      readShowcase('src/data/links.ts'),
      readShowcase('src/data/registry.ts'),
      readShowcase('src/data/projects.ts'),
      readShowcase('src/data/publicRoutes.ts'),
      readShowcase('src/components/Nav.astro'),
      readShowcase('src/components/GitHubIcon.astro'),
      readShowcase('public/_redirects'),
      readFile(new URL('../../catalog/generated/public.json', import.meta.url), 'utf8'),
    ]);

    const saasMaker = JSON.parse(catalog).products.find(
      (product: { id: string }) => product.id === 'saas-maker'
    );
    expect(links).toMatch(/https:\/\/github\.com\/sarthakagrawal927['"]/);
    expect(links).toMatch(/https:\/\/github\.com\/sass-maker['"]/);
    expect(saasMaker.repositoryUrl).toBe('https://github.com/sass-maker/saas-maker');
    expect(saasMaker.roadmapUrl).toBe('https://github.com/sass-maker/saas-maker/issues');
    expect([links, registrySource, projectsSource, routesSource, navSource].join('\n')).not.toMatch(
      /github\.com\/sass-maker\/fleet-workspace/
    );
    expect(registrySource).toMatch(
      /PAGED_PRODUCTS = REGISTRY_PRODUCTS\.filter\(\(product\) => product\.id !== 'saas-maker'\)/
    );
    expect(projectsSource).toMatch(/\['personal-website', 'saas-maker'\]\.includes\(product\.id\)/);
    expect(routesSource).toMatch(/CORE\.flatMap/);
    expect(routesSource).toMatch(/\.\.\.DIRECTORY_PROJECTS/);
    expect(routesSource).toMatch(/\.\.\.ARCHIVED_REPOSITORY_PROJECTS/);
    expect(routesSource).toMatch(/profile\.makerNote/);
    expect(navSource).toMatch(/GITHUB_REPO_URL/);
    expect(navSource).toMatch(/aria-label="GitHub repository"/);
    expect(navSource).toMatch(/<GitHubIcon/);
    expect(navSource).not.toMatch(/>GitHub ↗<\/a>/);
    expect(iconSource).toMatch(/viewBox="0 0 16 16"/);
    expect(iconSource).toMatch(/width="20"/);
    expect(iconSource).toMatch(/height="20"/);
    expect(iconSource).toMatch(/fill="currentColor"/);
    expect(iconSource).toMatch(/aria-hidden="true"/);
    expect(iconSource).toMatch(/M8 0C3\.58/);
    expect(navSource).not.toMatch(/\/#package|Public source index/);
    expect(redirects).toMatch(/^\/p\/saas-maker \/ 301$/m);
    expect(redirects).toMatch(/^\/p\/saas-maker\.md \/index\.md 301$/m);
  });

  it('exposes the complete learning article to agents', async () => {
    const [routesSource, articleMarkdown] = await Promise.all([
      readShowcase('src/data/publicRoutes.ts'),
      readShowcase('src/data/articles/skills-should-declare-capabilities-not-model-names.md'),
    ]);

    expect(routesSource).toMatch(/markdown: learning\.markdown/);
    expect(articleMarkdown).toMatch(/## What is the methodology\?/);
    expect(articleMarkdown).toMatch(/## Where does it fall short\?/);
    expect(articleMarkdown).toMatch(/## Sources and implementation/);
    expect(articleMarkdown.split(/\s+/u).length).toBeGreaterThan(700);
    expect(articleMarkdown).not.toMatch(/full article is available at/i);
  });

  it('publishes the canonical reusable tooling directory', async () => {
    const [page, data, nav, agentCatalog, llms] = await Promise.all([
      readShowcase('src/pages/tools.astro'),
      readShowcase('src/data/tooling.ts'),
      readShowcase('src/components/Nav.astro'),
      readShowcase('src/pages/api/ai.ts'),
      getLlms().then((response) => response!.text()),
    ]);

    expect(page).toMatch(/Tools that survived reuse/);
    expect(page).toMatch(/TOOLING_GROUPS/);
    expect(data).toMatch(/\.\.\/\.\.\/\.\.\/\.\.\/tooling/);
    expect(nav).toMatch(/href="\/tools"/);
    expect(agentCatalog).toMatch(/TOOLING_CAPABILITIES/);
    expect(agentCatalog).toMatch(/sass-maker\/saas-maker\/tooling/);
    expect(llms).toContain('https://sassmaker.com/tools.md');
  });

  it('keeps the homepage curated and reserves full enumeration for /projects', async () => {
    const [home, fleet, layout, routes, projects] = await Promise.all([
      readShowcase('src/pages/index.astro'),
      readShowcase('src/components/Fleet.astro'),
      readShowcase('src/layouts/Layout.astro'),
      readShowcase('src/data/publicRoutes.ts'),
      readShowcase('src/data/projects.ts'),
    ]);

    expect(home).toMatch(/<Hero \/>/);
    expect(home).toMatch(/SaaS Maker — Fleet products and shared tooling/);
    expect(fleet).toMatch(/DIRECTORY_COUNT/);
    expect(fleet).toMatch(/Open the complete directory/);
    expect(fleet).toMatch(/<h2 id="learning-title"/);
    expect(fleet).not.toMatch(/ACTIVE_GROUPS|PAST_PROJECTS|catalog-row|archive-wall/);
    expect(fleet).not.toMatch(/project identities|accounted for once/);
    expect(layout).toMatch(/<link rel="stylesheet" href="\/footer\.css"/);
    expect(layout).toMatch(/<script is:inline type="module" src="\/footer\.js"/);
    expect(layout).toContain('<studio-footer');
    expect(layout).toContain('catalog-id="saas-maker"');
    expect(layout).not.toMatch(
      /src="(?:https:\/\/sassmaker\.com)?\/(?:newsletter-capture|project-strip|ai-chat-footer|feedback-launcher)\.js/
    );
    expect(routes).toMatch(/# Products in focus/);
    expect(routes).toMatch(/# Complete directory/);
    expect(routes).toMatch(/CORE\.flatMap/);
    expect(routes).not.toMatch(/publicCatalog\.pastProjects\.flatMap/);
    expect(projects).toMatch(/products\.filter\(\(product\) => product\.spotlight\)/);
    expect(projects).not.toMatch(/ACTIVE_GROUPS|PAST_PROJECTS/);
  });

  it('publishes one expanded profile and Markdown route for current, archived, and past repository identities', async () => {
    const [detailPage, routesSource, catalogSource] = await Promise.all([
      readShowcase('src/pages/p/[id].astro'),
      readShowcase('src/data/publicRoutes.ts'),
      readFile(new URL('../../catalog/generated/public.json', import.meta.url), 'utf8'),
    ]);
    const catalog = JSON.parse(catalogSource);

    const currentIds = catalog.directory.map((project: { id: string }) => project.id);
    const archivedIds = catalog.archivedDirectory.map((project: { id: string }) => project.id);
    const pastRepositoryIds = catalog.pastProjects.map((project: { id: string }) => project.id);
    expect(currentIds).not.toContain('significanthobbies');
    expect(archivedIds).toContain('significanthobbies');
    expect(currentIds).toEqual(
      expect.arrayContaining(catalog.products.map((product: { id: string }) => product.id))
    );
    for (const id of new Set([...currentIds, ...archivedIds, ...pastRepositoryIds])) {
      const path = id === 'saas-maker' ? '/' : '/p/' + id;
      expect(PUBLIC_ROUTES.filter((route) => route.path === path)).toHaveLength(1);
    }
    expect(detailPage).toMatch(/\.\.\.DIRECTORY_PROJECTS/);
    expect(detailPage).toMatch(/\.\.\.ARCHIVED_DIRECTORY_PROJECTS/);
    expect(detailPage).toMatch(/\.\.\.ARCHIVED_REPOSITORY_PROJECTS/);
    expect(detailPage).toMatch(/Why I made this\./);
    expect(detailPage).toMatch(/Public anatomy/);
    expect(detailPage).toMatch(/current\.makerNote/);
    expect(detailPage).toMatch(/current\.purposeContract/);
    expect(detailPage).toMatch(/formatDirectoryDate\(current\.firstCommitAt\)/);
    expect(detailPage).toMatch(/formatDirectoryDate\(current\.latestCommitAt\)/);
    expect(detailPage).toMatch(/'Not retained'/);
    expect(routesSource).toMatch(/Product contract/);
    expect(routesSource).toMatch(/path: `\/p\/\$\{product\.id\}`/);
    expect(routesSource).toMatch(/This profile is generated from reviewed public facts/);
  });

  it('reuses the existing iOS identities as directory logos', async () => {
    const [catalogSource, directoryPage, detailPage] = await Promise.all([
      readFile(new URL('../../catalog/generated/public.json', import.meta.url), 'utf8'),
      readShowcase('src/pages/projects.astro'),
      readShowcase('src/pages/p/[id].astro'),
    ]);
    const directory = JSON.parse(catalogSource).directory as Array<{
      id: string;
      logoUrl?: string;
    }>;

    expect(directory.some(({ id }) => id === 'setline')).toBe(false);
    for (const id of ['anchor', 'calorie']) {
      const project = directory.find((entry) => entry.id === id);
      expect(project?.logoUrl).toBe(`/images/project-icons/${id}.png`);
      const icon = await readFile(
        new URL(`../../apps/showcase/public${project?.logoUrl}`, import.meta.url)
      );
      expect(icon.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    expect(directoryPage).toMatch(/project\.logoUrl/);
    expect(detailPage).toMatch(/current\.logoUrl/);
  });
});

describe('submission kit public routes', () => {
  it('makes every kit discoverable by name on the existing Launchkit page', async () => {
    const page = await readShowcase('src/pages/launchkit.astro');
    expect(page).toContain('SUBMISSION_KITS.map');
    expect(page).toContain('id="product-kit-search"');
    expect(page).toContain('data-kit-name={kit.name.toLocaleLowerCase()}');
    expect(page).toContain('kit.briefUrl');
    expect(page).toContain('PNG logo');
    expect(page).toContain("kit.id !== 'saas-maker'");
  });
  it('serves every eligible profile and no unavailable profiles with the exact public assets', async () => {
    const eligible = DIRECTORY_PROJECTS.filter(
      (project) =>
        project.roster === 'current' &&
        project.shareable === true &&
        project.availability === 'public-link'
    );
    expect(SUBMISSION_KITS.map(({ id }) => id)).toEqual(eligible.map(({ id }) => id));
    const response = getSubmissionKits();
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect((await response.json()).kits).toEqual(SUBMISSION_KITS);
    const paths = kitPaths();
    expect(paths.map(({ params }) => params.id)).toEqual(eligible.map(({ id }) => id));
    for (const path of paths) {
      const project = eligible.find(({ id }) => id === path.params.id)!;
      const kit = await getKit({ props: path.props }).json();
      expect(kit.assets.map(({ filename }) => filename)).toEqual(
        (project.submission?.assets ?? []).map(({ filename }) => filename)
      );
      const brief = await getBrief({ props: path.props }).text();
      expect(brief).toContain(project.name);
      expect(brief).toContain('**May create accounts:** no');
      expect(brief).toContain('**May publish/submit listings:** no');
      expect(brief).toContain('**May accept reciprocal-badge requirements:** no');
      expect(brief).toContain('**May spend money:** no');
      expect(kit.pricingModel).toBe(project.submission?.pricingModel ?? null);
    }
  });
});
