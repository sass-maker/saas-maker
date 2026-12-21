import { describe, expect, it } from 'vitest';
import { onRequest } from '../../apps/showcase/functions/_middleware';

const SITE = 'https://sassmaker.com';

// Routes the static build emits. Everything else is a genuine 404.
const PAGES = ['/', '/learnings', '/projects', '/studio', '/tools', '/ideas', '/changelog'];

function pageHtml(pathname: string): string {
  return `<!doctype html><html lang="en"><head><link rel="canonical" href="${SITE}${pathname}" /></head><body>page</body></html>`;
}

/**
 * Stands in for the Cloudflare Pages asset server, including the detail that
 * caused issue #93: a HEAD request is answered with a null body. The
 * middleware used to read that empty body, find no canonical URL in it, and
 * classify every interior page as a soft-404.
 */
function assetServer(request: Request): Response {
  const { pathname } = new URL(request.url);
  const found = PAGES.includes(pathname);
  const body = found ? pageHtml(pathname) : '<!doctype html><html><body>404</body></html>';
  return new Response(request.method === 'HEAD' ? null : body, {
    status: found ? 200 : 404,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

type MiddlewareContext = Parameters<typeof onRequest>[0];

function contextFor(request: Request): MiddlewareContext {
  return {
    request,
    next: (input?: Request) =>
      Promise.resolve(assetServer(input instanceof Request ? input : request)),
    env: {
      ASSETS: { fetch: (input: Request) => Promise.resolve(assetServer(input)) },
    },
  } as unknown as MiddlewareContext;
}

function respond(path: string, method: 'GET' | 'HEAD'): Promise<Response> {
  return Promise.resolve(onRequest(contextFor(new Request(`${SITE}${path}`, { method }))));
}

describe('showcase middleware verb parity', () => {
  it('answers HEAD with the same status as GET on every public route', async () => {
    for (const path of [...PAGES, '/p/anchor-does-not-exist', '/nope']) {
      const [head, get] = await Promise.all([respond(path, 'HEAD'), respond(path, 'GET')]);
      expect(`${path} HEAD=${head.status}`).toBe(`${path} HEAD=${get.status}`);
    }
  });

  it('serves interior routes to HEAD instead of soft-404ing them', async () => {
    const head = await respond('/learnings', 'HEAD');
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get('vary')).toMatch(/Accept/);
  });

  it('still 404s unknown routes for both verbs', async () => {
    expect((await respond('/nope', 'HEAD')).status).toBe(404);
    expect((await respond('/nope', 'GET')).status).toBe(404);
  });

  it('keeps the file build format that maps slashless URLs onto .html assets', async () => {
    const config = await import('node:fs/promises').then((fs) =>
      fs.readFile(new URL('../../apps/showcase/astro.config.mjs', import.meta.url), 'utf8')
    );
    expect(config).toMatch(/trailingSlash: 'never'/);
    expect(config).toMatch(/format: 'file'/);
  });

  it('keeps public directory email text inside Cloudflare exclusion markers', async () => {
    const layout = await import('node:fs/promises').then((fs) =>
      fs.readFile(new URL('../../apps/showcase/src/layouts/Layout.astro', import.meta.url), 'utf8')
    );
    expect(layout).toMatch(/<!--email_off-->\s*<slot\s*\/>\s*<!--\/email_off-->/);
  });
});

describe('retired studio profile', () => {
  it.each([
    ['/p/saas-maker', '/'],
    ['/p/saas-maker.md', '/index.md'],
  ])('redirects %s before any asset or registry lookup', async (path, target) => {
    for (const method of ['GET', 'HEAD']) {
      for (const accept of ['text/html', 'text/markdown']) {
        for (const query of ['', '?utm_source=directory&tag=a%2Bb']) {
          const request = new Request(SITE + path + query, { method, headers: { accept } });
          const unexpected = () => {
            throw new Error('Retired links must not fetch any assets');
          };
          const response = await onRequest({
            request,
            env: { ASSETS: { fetch: unexpected } },
            next: unexpected,
          } as unknown as MiddlewareContext);
          expect(response.status).toBe(301);
          expect(response.headers.get('location')).toBe(target + query);
          expect(response.body).toBeNull();
        }
      }
    }
  });

  it('leaves unrelated profiles and other methods to their existing handlers', async () => {
    expect((await respond('/p/saas-maker-extra', 'GET')).status).toBe(404);
    const request = new Request(SITE + '/p/saas-maker.md', { method: 'POST' });
    expect((await onRequest(contextFor(request))).status).toBe(404);
  });
});
