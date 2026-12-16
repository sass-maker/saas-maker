import { buildSubmissionKit, submissionBrief } from '../../../../scripts/submission-kits.mjs';
import { feedbackPackage, hostedFeedback, installFeedback } from './feedbackPackage';
import { PACKAGE_URL } from './links';
import { PUBLIC_ROUTE_DETAILS } from './publicRouteDetails';
import publicCatalog from '../../../../catalog/generated/public.json';
import tokenWorld from './tokenWorld.json';
import { CHANGELOG } from './changelog';
import { FUNDING, FUNDING_DOCS, FUNDING_VIEWS } from './funding';
import archiveMd from './funding-docs/archive.md?raw';
import materialsMd from './funding-docs/materials.md?raw';
import methodologyMd from './funding-docs/methodology.md?raw';
import strategyMd from './funding-docs/strategy.md?raw';
import { DOMAIN_RANKS, RANKS_UPDATED } from './domainRanks';
import { LEARNINGS } from './learnings';
import ideas from './ideas.json';
import { CORE } from './projects';
import {
  ARCHIVED_DIRECTORY_PROJECTS,
  ARCHIVED_REPOSITORY_PROJECTS,
  DIRECTORY_PROJECTS,
  type ArchivedDirectoryProject,
  type ArchivedRepositoryProject,
  type DirectoryProject,
} from './directory';
import { STUDIO_PROFILE } from './studio';
import { TOOLING_CAPABILITIES, TOOLING_GROUPS } from './tooling';

export type PublicRoute = {
  title?: string;
  id: string;
  path: string;
  description: string;
  kind: 'article' | 'collection' | 'profile' | 'static';
  markdown: string;
};

const SITE_URL = 'https://sassmaker.com';

type PublicProductProfile = DirectoryProject | ArchivedDirectoryProject | ArchivedRepositoryProject;

function productMarkdown(product: PublicProductProfile): string {
  const archived = product.roster !== 'current';
  const archivedRepository = product.roster === 'archived-repository';
  const profile = product as DirectoryProject;
  const describedProduct = product as DirectoryProject | ArchivedDirectoryProject;
  const form = archivedRepository ? 'Standalone repository' : describedProduct.form;
  const platforms = archivedRepository ? ['GitHub'] : describedProduct.platforms;
  const technologies = archivedRepository ? [] : describedProduct.technologies;
  const lines = [
    `# ${product.name}`,
    '',
    product.description,
    '',
    ...(archived
      ? [
          archivedRepository
            ? 'Past standalone repository. This historical profile remains available with its public source link; it is not part of the current product roster.'
            : 'Archived identity. This historical profile is retained for reference; no public destination is listed.',
          '',
        ]
      : []),
    ...(!archived ? ['## Why I made this', '', profile.makerNote, ''] : []),
    ...(!archived && profile.purposeContract
      ? [
          '## Product contract',
          '',
          profile.purposeContract.purpose,
          '',
          `- Audience: ${profile.purposeContract.audience}`,
          `- Outcome: ${profile.purposeContract.outcome}`,
          `- Mechanism: ${profile.purposeContract.mechanism}`,
          '',
        ]
      : []),
    '## Public anatomy',
    '',
    `- Form: ${form}`,
    `- Platforms: ${platforms.join(', ')}`,
    ...(technologies.length > 0 ? [`- Prominent tools: ${technologies.join(', ')}`] : []),
    ...(!archived ? [`- Availability: ${profile.availability}`] : []),
    '',
  ];
  const links = archivedRepository
    ? [{ title: 'Source', url: product.repositoryUrl }]
    : archived
      ? []
      : [
          ...(profile.publicUrl
            ? [{ title: profile.publicUrlLabel ?? 'Product', url: profile.publicUrl }]
            : []),
          ...(profile.changelogUrl ? [{ title: 'Changelog', url: profile.changelogUrl }] : []),
          ...(profile.roadmapUrl ? [{ title: 'Issues', url: profile.roadmapUrl }] : []),
          ...(profile.repositoryUrl ? [{ title: 'Source', url: profile.repositoryUrl }] : []),
        ];

  if (links.length > 0) {
    lines.push(
      '## Public evidence',
      '',
      ...links.map((link) => `- [${link.title}](${link.url})`),
      ''
    );
  }

  const kit = !archived ? buildSubmissionKit(profile) : undefined;
  if (kit)
    lines.push(
      '## Submission kit',
      '',
      `[Machine-readable kit](${kit.kitUrl}) · [Download brief](${kit.briefUrl})`,
      '',
      submissionBrief(kit).replace(/^#/gm, '##'),
      ''
    );

  lines.push(
    '## Directory boundary',
    '',
    `This profile is generated from reviewed public facts. Private work and operations stay private.`,
    ''
  );
  return lines.join('\n');
}

function homeMarkdown(): string {
  const latestLearning = LEARNINGS[0];
  const featuredProducts = CORE.flatMap((project) => [
    `### ${project.name}`,
    '',
    project.desc,
    '',
    `- SaaS Maker profile: ${SITE_URL}${project.href}`,
    '',
  ]);

  return [
    '# SaaS Maker',
    '',
    STUDIO_PROFILE.oneLine,
    '',
    `Founded and built by [${STUDIO_PROFILE.owner.name}](${STUDIO_PROFILE.owner.url}).`,
    '',
    '## Studio thesis',
    '',
    STUDIO_PROFILE.thesis,
    '',
    `> ${STUDIO_PROFILE.ownerVoice}`,
    '',
    `- Human page: ${SITE_URL}/studio`,
    `- Markdown: ${SITE_URL}/studio.md`,
    '',
    '## Tokens Spent for the World',
    '',
    `${tokenWorld.lifetimeTokens.toLocaleString('en-US')} verified model tokens across ${tokenWorld.projectsContributing} contributing project as of ${tokenWorld.snapshotDate}.`,
    '',
    `- Latest seeded day: ${tokenWorld.todayTokens.toLocaleString('en-US')} tokens`,
    `- Last updated at: ${tokenWorld.lastUpdatedAt}`,
    '- Projects used: Worldwide',
    `- Projects contributing: ${tokenWorld.projectsContributing}`,
    `- Coverage: ${tokenWorld.coverage}`,
    '',
    '## Products in focus',
    '',
    ...featuredProducts,
    '## Complete directory',
    '',
    `The current product roster is at ${SITE_URL}/projects; archived identities are listed separately at ${SITE_URL}/archive.json.`,
    '',
    `- Human directory: ${SITE_URL}/projects`,
    `- Agent-readable directory: ${SITE_URL}/projects.md`,
    `- JSON directory: ${SITE_URL}/projects.json`,
    '',
    '## Latest learning',
    '',
    `### ${latestLearning.title}`,
    '',
    latestLearning.description,
    '',
    `- Article: ${SITE_URL}${latestLearning.href}`,
    `- Published: ${latestLearning.publishedAt}`,
    `- Author: ${latestLearning.author}`,
    '',
    '## Public package',
    '',
    feedbackPackage.destination,
    '',
    '```sh',
    installFeedback,
    '```',
    '',
    feedbackPackage.instructions,
    '',
    '```tsx',
    feedbackPackage.example,
    '```',
    '',
    hostedFeedback,
    '',
    `- npm package: ${PACKAGE_URL}`,
    '',
    `- Package overview: ${SITE_URL}/#package`,
    '',
    '## A focused engineering pilot',
    '',
    'Verify one AI-built feature before release. AI agents inspect one critical workflow in a TypeScript/Node application, run reproducible checks, and write a report of defects and verification limits. Sarthak is the contact for scope and payment.',
    '',
    '$500 USD: $250 to start and $250 on delivery, within three working days after scope and runnable setup are agreed. Fixes are separately scoped.',
    '',
    `- Real sample report: ${SITE_URL}/evidence/feature-verification-anime-list-2026-10-02.md`,
    '- Discuss the pilot: team@sassmaker.com',
  ].join('\n');
}

function studioMarkdown(): string {
  return [
    `# ${STUDIO_PROFILE.name} studio thesis`,
    '',
    STUDIO_PROFILE.oneLine,
    '',
    `Founder and builder: [${STUDIO_PROFILE.owner.name}](${STUDIO_PROFILE.owner.url})`,
    '',
    '## Why the studio exists',
    '',
    STUDIO_PROFILE.thesis,
    '',
    '## The owner’s position on AI',
    '',
    `> ${STUDIO_PROFILE.ownerVoice}`,
    '',
    STUDIO_PROFILE.aiPosition,
    '',
    '## Operating principles',
    '',
    ...STUDIO_PROFILE.principles.flatMap((principle) => [
      `### ${principle.title}`,
      '',
      principle.summary,
      '',
    ]),
    '## Representative work',
    '',
    ...STUDIO_PROFILE.representativeWork.flatMap((project) => [
      `### ${project.name}`,
      '',
      project.description,
      '',
      project.studioSignal,
      '',
      `- Why it was made: ${project.makerNote}`,
      `- SaaS Maker profile: ${project.profileUrl}`,
      ...(project.destinationUrl ? [`- Product: ${project.destinationUrl}`] : []),
      ...(project.repositoryUrl ? [`- Source: ${project.repositoryUrl}`] : []),
      '',
    ]),
    '## Boundaries',
    '',
    ...STUDIO_PROFILE.boundaries.map((boundary) => `- ${boundary}`),
    '',
    `- Complete project register: ${SITE_URL}/projects`,
    `- Machine-readable studio and project catalog: ${SITE_URL}/api/ai`,
  ].join('\n');
}

function directoryMarkdown(): string {
  const entries = publicCatalog.directory.flatMap((project) => [
    `## ${project.name}`,
    '',
    project.description,
    '',
    `> ${project.makerNote}`,
    '',
    `- Project note: ${SITE_URL}${project.id === 'saas-maker' ? '/' : `/p/${project.id}`}`,
    `- Form: ${project.form}`,
    `- Platforms: ${project.platforms.join(', ')}`,
    `- Uses: ${project.technologies.join(', ')}`,
    `- Availability: ${project.availability}`,
    ...(project.publicUrl ? [`- Public destination: ${project.publicUrl}`] : []),
    ...(project.repositoryUrl ? [`- Public source: ${project.repositoryUrl}`] : []),
    '',
  ]);
  const archive = publicCatalog.archivedDirectory.flatMap((project) => [
    `## ${project.name}`,
    '',
    project.description,
    '',
    `- Historical profile: ${SITE_URL}/p/${project.id}`,
    '- Status: archived identity; no public destination exposed',
    '',
  ]);
  const pastRepositories = ARCHIVED_REPOSITORY_PROJECTS.flatMap((project) => [
    `## ${project.name}`,
    '',
    project.description,
    '',
    `- Historical profile: ${SITE_URL}/p/${project.id}`,
    `- Public source: ${project.repositoryUrl}`,
    '- Status: past standalone repository; excluded from the current product roster',
    '',
  ]);

  return [
    '# SaaS Maker current product directory',
    '',
    `${publicCatalog.directory.length} current product profiles. Availability is labeled per profile; an included profile does not imply a public destination or completed product.`,
    '',
    publicCatalog.historySemantics,
    '',
    ...entries,
    '# Archived identities',
    '',
    'These historical profiles are kept separately from the current product directory.',
    '',
    ...archive,
    '# Past standalone repositories',
    '',
    'These public repository profiles remain available as historical routes and do not count as current or archived product identities.',
    '',
    ...pastRepositories,
  ].join('\n');
}

function ideasMarkdown(): string {
  return [
    '# SaaS Maker ideas',
    '',
    'A scored decision ledger of tech-heavy product ideas. This is a SaaS Maker surface, not a separate product identity.',
    '',
    '## Scoring',
    '',
    '- Fun = F + T: enjoyment plus technical challenge.',
    '- Money = M + Feas - C: raw potential plus solo feasibility, less competition.',
    '- The dataset is hard-filtered to T >= 7.',
    '',
    `- Human catalog: ${SITE_URL}/ideas`,
    `- JSON dataset: ${SITE_URL}/ideas.json`,
    `- Total ideas: ${ideas.length}`,
    '',
    '## Catalog',
    '',
    ...ideas.flatMap((idea, index) => [
      `### ${index + 1}. ${idea.best_bet ? 'Best bet' : 'Idea'}`,
      '',
      idea.idea,
      '',
      `- Money: ${idea.money}`,
      `- Fun: ${idea.fun}`,
      `- Feasibility: ${idea.f_feas}/10${idea.f_feas_why ? ` — ${idea.f_feas_why}` : ''}`,
      `- Customer: ${idea.customer}`,
      `- Source: ${idea.source}`,
      '',
    ]),
  ].join('\n');
}

function toolsMarkdown(): string {
  return [
    '# SaaS Maker reusable tools',
    '',
    'The canonical public register of credential-free Fleet workflows, agent skills, scripts, templates, and guides that have earned reuse across projects.',
    '',
    `- Human catalog: ${SITE_URL}/tools`,
    `- JSON catalog: ${SITE_URL}/tools.json`,
    `- Total reusable capabilities: ${TOOLING_CAPABILITIES.length}`,
    '',
    ...TOOLING_GROUPS.filter((group) => group.items.length > 0).flatMap((group) => [
      `## ${group.label}`,
      '',
      ...group.items.flatMap((item) => [
        `### ${item.name}`,
        '',
        item.summary,
        '',
        `- Capability ID: ${item.id}`,
        `- Source: https://github.com/sass-maker/saas-maker/blob/main/tooling/${item.path}`,
        '',
      ]),
    ]),
  ].join('\n');
}

const fixedRoutes: PublicRoute[] = [
  {
    id: 'directory',
    path: '/',
    description: 'Software as a specialized service: a living studio of focused products',
    kind: 'collection',
    markdown: homeMarkdown(),
  },
  {
    id: 'studio',
    path: '/studio',
    description: STUDIO_PROFILE.oneLine,
    kind: 'static',
    markdown: studioMarkdown(),
  },
  {
    id: 'projects',
    path: '/projects',
    description: 'Public directory of shareable Fleet projects and experiments',
    kind: 'collection',
    markdown: directoryMarkdown(),
  },
  {
    id: 'ideas',
    path: '/ideas',
    description: 'Scored decision ledger of tech-heavy product ideas',
    kind: 'collection',
    markdown: ideasMarkdown(),
  },
  {
    id: 'tools',
    path: '/tools',
    description: 'Canonical public catalog of reusable Fleet capabilities',
    kind: 'collection',
    markdown: toolsMarkdown(),
  },
  {
    id: 'launchdesk',
    path: '/launchdesk',
    description: 'SaaS Maker launch-destination catalog with source-attributed metrics',
    kind: 'collection',
    markdown: [
      '# SaaS Maker launch catalog',
      '',
      'A provenance-honest catalog of launch and submission destinations. Reported DR, link type, pricing and submission routes are shown with their source claims rather than smoothed away.',
      '',
      `- Catalog: ${SITE_URL}/launchdesk`,
      `- JSON: ${SITE_URL}/launchdesk.json`,
      `- Per-platform playbooks: ${SITE_URL}/launchdesk-playbooks.json (index) and ${SITE_URL}/launchdesk/<domain>.json`,
      `- Per-project coverage ledger: ${SITE_URL}/launch-coverage.json`,
      `- Free agent-executable toolkit: ${SITE_URL}/launchkit`,
      `- Source: https://github.com/sass-maker/saas-maker`,
      '',
    ].join('\n'),
  },
  {
    id: 'launchkit',
    path: '/launchkit',
    description:
      'Plan a product launch with your AI agent: verified facts, qualified destinations and an inspectable submission pack',
    kind: 'static',
    markdown: [
      '# SaaS Maker Launchkit',
      '',
      'A free toolkit to prepare a product brief, compare launch destinations and verify submission requirements with your AI agent. Research and preparation need no SaaS Maker account or payment; each destination sets its own terms.',
      '',
      '## From product facts to a useful shortlist',
      '',
      '1. Record who the product helps, what is available today, its canonical URL, a working access path and evidence behind claims. Keep benchmark workloads and limits visible.',
      '2. Choose the audience before the metric. Compare fit, route, pricing and link conditions. Reported DR is a dated source claim, not proof of relevant traffic or endorsement.',
      '3. Verify the current official route, eligibility, existing listing, required assets, fees, badge conditions and approval queue. Uncertain routes stay research items; a shortlist can contain fewer than ten destinations.',
      '4. Save tailored copy, sources, date checked and blockers. A prepared pack is ready for review. An intake receipt means submitted; live requires a public listing URL that resolves without login.',
      '',
      `- Example verification-tool brief: ${SITE_URL}/p/codevetter#submission-kit`,
      `- Example browser-training brief: ${SITE_URL}/p/posttrainllm#submission-kit`,
      '',
      'Submitting, messaging, account creation, spending or badge changes requires the operator campaign permission. Keep those actions separate from research and preparation.',
      '',
      `- Manifest: ${SITE_URL}/launchkit.json`,
      `- Product submission kits: ${SITE_URL}/submission-kits.json`,
      `- Product brief: ${SITE_URL}/p/<product-id>/brief.txt`,
      `- Human page: ${SITE_URL}/launchkit`,
      `- Destination catalog: ${SITE_URL}/launchdesk.json`,
      `- Playbook index: ${SITE_URL}/launchdesk-playbooks.json`,
      `- Playbook pattern: ${SITE_URL}/launchdesk/<domain>.json`,
      `- Source: https://github.com/sass-maker/saas-maker/tree/main/tooling/launchkit`,
      '',
      '## Quickstart',
      '',
      '```bash',
      'git clone --depth 1 https://github.com/sass-maker/saas-maker.git',
      'cd saas-maker && cp tooling/launchkit/brief.template.md brief.md',
      'node tooling/launchkit/scripts/plan-run.mjs --brief brief.md --n 10 --out run-plan.json',
      'node tooling/launchkit/scripts/report.mjs --tracker tracker.json',
      '```',
      '',
      'Honesty rules: playbook grade "researched" means assembled from cited public pages, not a completed submission. A saved draft is prepared, a confirmed date is scheduled, and live requires a resolving public URL.',
      '',
    ].join('\n'),
  },
  {
    id: 'funding',
    path: '/funding',
    description: 'Funding and accelerator directory — 184 programs with per-row evidence grading',
    kind: 'collection',
    markdown: [
      '# SaaS Maker funding directory',
      '',
      `${FUNDING.count} accelerators, residencies, funds, credit schemes, and resources — one row per specific program, with fit, terms, deadlines, and evidence quality preserved per row.`,
      '',
      `Imported from the Funding & Accelerators workspace rebuilt ${FUNDING.workspaceRebuilt}. Assessments — fit, priority, recommendation — are the portfolio's judgment, not the programs' claims. Stale, niche, and unresolved items stay searchable rather than being deleted or presented as fact.`,
      '',
      `- Directory: ${SITE_URL}/funding`,
      `- JSON: ${SITE_URL}/funding.json`,
      `- Per-program records: ${SITE_URL}/funding/<slug>`,
      `- Docs: ${FUNDING_DOCS.map((doc) => `${SITE_URL}/funding/docs/${doc.slug}`).join(', ')}`,
      '',
      '## Decision views',
      '',
      ...FUNDING_VIEWS.map(
        (view) => `- ${view.label} — ${view.slugs.length} programs (original workspace ordering)`
      ),
      '',
    ].join('\n'),
  },
  {
    id: 'search',
    path: '/search',
    description: 'Unified search across every public SaaS Maker surface',
    kind: 'collection',
    markdown: [
      '# SaaS Maker search',
      '',
      'One index across products, ideas, funding programs, launch destinations, tools, learnings, docs, and pages.',
      '',
      `- Human search: ${SITE_URL}/search?q=<query>`,
      `- Full machine index: ${SITE_URL}/search.json — fetch once, filter on title+summary+keywords`,
      '',
    ].join('\n'),
  },
  {
    id: 'ranks',
    path: '/ranks',
    description: 'Provider-reported Ahrefs DR board for all owned Fleet domains',
    kind: 'collection',
    markdown: [
      '# SaaS Maker domain ranks',
      '',
      `Provider-reported Ahrefs Domain Rating for ${DOMAIN_RANKS.length} owned Fleet domains. Snapshot of ${RANKS_UPDATED}; a missing rating means "not reported", never zero.`,
      '',
      `- Human board: ${SITE_URL}/ranks`,
      `- JSON: ${SITE_URL}/ranks.json`,
      '',
      ...DOMAIN_RANKS.map(
        (rank) =>
          `- ${rank.domain}: DR ${rank.current === null ? 'not reported' : rank.current}${
            rank.delta !== null && rank.delta !== 0
              ? ` (${rank.delta > 0 ? '+' : ''}${rank.delta.toFixed(1)})`
              : ''
          }${rank.tracked ? '' : ' — history only'}`
      ),
      '',
    ].join('\n'),
  },
  {
    id: 'privacy',
    path: '/privacy',
    description: 'Privacy policy for the SaaS Maker product directory',
    kind: 'static',
    markdown: `# SaaS Maker privacy policy

Last updated: July 24, 2026

## What this site is

sassmaker.com is a static directory for maintained products. It does not require an account and does not collect form submissions on this domain.

## What we may collect

- Cloudflare may log standard request metadata such as IP address, user agent, and path at the edge.
- Individual linked products have their own policies.

## Contact

- Email: sarthakagrawal927@gmail.com
- Website: https://sarthakagrawal.dev
`,
  },
  {
    id: 'terms',
    path: '/terms',
    description: 'Terms of use for the SaaS Maker product directory',
    kind: 'static',
    markdown: `# SaaS Maker terms of use

Last updated: July 24, 2026

## Use of this site

sassmaker.com describes open-source and personal projects maintained by Sarthak Agrawal. Content is provided as-is for informational purposes. Linked products may have separate terms.

## No warranty

Software and documentation are provided without warranty. You use linked products and repositories at your own risk.

## Contact

- Email: sarthakagrawal927@gmail.com
- Website: https://sarthakagrawal.dev
`,
  },
  {
    id: 'changelog',
    path: '/changelog',
    description: 'Product-owned history of meaningful changes shipped by SaaS Maker',
    kind: 'collection',
    markdown: [
      '# SaaS Maker changelog',
      '',
      'A product-owned history of meaningful changes shipped by SaaS Maker.',
      '',
      ...CHANGELOG.flatMap((entry) => [
        `## ${entry.label} — ${entry.title}`,
        '',
        entry.summary,
        '',
        ...entry.changes.map((change) => `- ${change}`),
        '',
      ]),
    ].join('\n'),
  },
  {
    id: 'learnings',
    path: '/learnings',
    description: 'First-party builder notes and agent-tooling learnings',
    kind: 'collection',
    markdown: [
      '# SaaS Maker learnings',
      '',
      'First-party notes from building products, agent workflows, and the systems around them.',
      '',
      ...LEARNINGS.flatMap((learning) => [
        `## ${learning.title}`,
        '',
        learning.description,
        '',
        `- Published: ${learning.publishedAt}`,
        `- Read: ${SITE_URL}${learning.href}`,
        `- Markdown: ${SITE_URL}${learning.href}.md`,
        '',
      ]),
    ].join('\n'),
  },
];

const learningRoutes: PublicRoute[] = LEARNINGS.map((learning) => ({
  id: `learning-${learning.href.split('/').filter(Boolean).at(-1)}`,
  path: learning.href,
  description: learning.description,
  kind: 'article',
  markdown: learning.markdown,
}));

const fundingDocMarkdown: Record<string, string> = {
  strategy: strategyMd,
  materials: materialsMd,
  methodology: methodologyMd,
  archive: archiveMd,
};

const fundingDocRoutes: PublicRoute[] = FUNDING_DOCS.map((doc) => ({
  id: `funding-doc-${doc.slug}`,
  title: doc.title,
  path: `/funding/docs/${doc.slug}`,
  description: doc.description,
  kind: 'article',
  markdown: fundingDocMarkdown[doc.slug],
}));

const productRoutes: PublicRoute[] = [
  ...DIRECTORY_PROJECTS,
  ...ARCHIVED_DIRECTORY_PROJECTS,
  ...ARCHIVED_REPOSITORY_PROJECTS,
]
  .filter((product) => product.id !== 'saas-maker')
  .map((product) => ({
    id: `product-${product.id}`,
    path: `/p/${product.id}`,
    description: product.description,
    kind: 'profile',
    markdown: productMarkdown(product),
  }));

export const PUBLIC_ROUTES = [
  ...fixedRoutes,
  ...fundingDocRoutes,
  ...learningRoutes,
  ...productRoutes,
  ...PUBLIC_ROUTE_DETAILS,
];

export function publicRouteUrl(route: PublicRoute): string {
  return new URL(route.path, SITE_URL).toString();
}

export function markdownPath(route: PublicRoute): string {
  if (route.path === '/') return 'index';
  return route.path.replace(/^\//, '');
}
