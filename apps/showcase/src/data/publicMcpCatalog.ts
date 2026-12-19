import publicCatalog from '../../../../catalog/generated/public.json';
import { LEARNINGS } from './learnings';
import { markdownPath, PUBLIC_ROUTES, publicRouteUrl } from './publicRoutes';

// These are an existing homepage section and a preserved Markdown file.
// Neither needs a new generated route.
const verificationSample =
  'https://sassmaker.com/evidence/feature-verification-anime-list-2026-10-02.md';

export const publicMcpCatalog = {
  products: publicCatalog.products,
  surfaces: [
    ...PUBLIC_ROUTES.map((route) => ({
      id: route.id,
      url: publicRouteUrl(route),
      md: `https://sassmaker.com/${markdownPath(route)}.md`,
      kind: route.kind,
      description: route.description,
    })),
    {
      id: 'feature-verification-pilot',
      url: 'https://sassmaker.com/#commission-title',
      md: 'https://sassmaker.com/index.md',
      kind: 'static',
      description:
        'Verify one AI-built feature before release. Feature verification pilot for one critical TypeScript/Node workflow. AI agents run reproducible checks and report defects and verification limits. Sarthak handles scope and payment. $500 USD, $250 to start and $250 on delivery, within three working days after scope and runnable setup are agreed. Fixes are separately scoped. Email team@sassmaker.com with the workflow and expected result. Leave out code, credentials and customer data.',
    },
    {
      id: 'feature-verification-anime-list',
      url: verificationSample,
      md: verificationSample,
      kind: 'article',
      description:
        'Read a sample report from the Anime List feature verification demo. Codex ran 17 local middleware tests to replay an existing invalid-route repair in the studio’s own app. No customer was involved. Deployment was outside the test scope.',
    },
  ],
  learnings: LEARNINGS.map((learning) => ({
    ...learning,
    url: `https://sassmaker.com${learning.href}`,
  })),
};
