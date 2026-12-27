import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appHealthEventProperties,
  handoffAppHealthNavigation,
  observeProjectDetail,
  shouldInterceptAppHealthNavigationClick,
  trackSampleOpen,
} from '../../apps/showcase/src/data/app-health-attribution';

async function readShowcase(relativePath: string) {
  return readFile(new URL(`../../apps/showcase/${relativePath}`, import.meta.url), 'utf8');
}

describe('bounded App Health CTA attribution', () => {
  it('marks ordinary and ambiguous traffic as unknown without copying query data', () => {
    expect(appHealthEventProperties('?note=PRIVATE_VALUE', 'project_directory', [])).toEqual({
      traffic_class: 'unknown',
      destination_id: 'project_directory',
    });
    expect(
      appHealthEventProperties('?fleet_qa=1&fleet_internal=1&token=PRIVATE_VALUE', null, [])
    ).toEqual({ traffic_class: 'unknown' });
    expect(appHealthEventProperties('?fleet_qa=1&fleet_qa=1', null, [])).toEqual({
      traffic_class: 'unknown',
    });
  });

  it('accepts only one explicit QA or internal marker and a curated public destination', () => {
    expect(appHealthEventProperties('?fleet_qa=1', 'project-one', ['project-one'])).toEqual({
      traffic_class: 'qa',
      destination_id: 'project-one',
    });
    expect(appHealthEventProperties('?fleet_internal=1', 'feedback_docs', [])).toEqual({
      traffic_class: 'internal',
      destination_id: 'feedback_docs',
    });
    expect(appHealthEventProperties('', 'https://private.example/path', [])).toEqual({
      traffic_class: 'unknown',
    });
    expect(
      JSON.stringify(appHealthEventProperties('?q=PRIVATE_VALUE', 'project_directory', []))
    ).not.toContain('PRIVATE_VALUE');
    expect(appHealthEventProperties('', 'not-in-server-allowlist', ['project-one'])).toEqual({
      traffic_class: 'unknown',
    });
  });

  it('records only the two fixed pilot actions with no destination or email content', async () => {
    const pilot = await readShowcase('src/components/Commission.astro');
    expect([...pilot.matchAll(/data-app-health-event="([^"]+)"/g)].map((hit) => hit[1])).toEqual([
      'pilot_sample_opened',
      'pilot_email_clicked',
    ]);
    expect(pilot).not.toContain('data-app-health-destination');
    expect(appHealthEventProperties('?body=private&subject=private', null, [])).toEqual({
      traffic_class: 'unknown',
    });
  });

  it('links straight to the sample inside the disclosure without changing the offer link', async () => {
    const hero = await readShowcase('src/components/Hero.astro');
    const pilot = await readShowcase('src/components/Commission.astro');
    expect(hero).toMatch(/href="#pilot-example"[^>]+data-app-health-event="pilot_sample_opened"/);
    expect(pilot).toContain('id="commission-title"');
    const report = pilot.match(/<details class="pilot-sample">([\s\S]*?)<\/details>/);
    expect(report?.[1]).toContain('id="pilot-example"');
  });

  it('counts one genuine sample open, ignoring closes, cancellations and synthetic clicks', () => {
    vi.useFakeTimers();
    try {
      const track = vi.fn();
      const details = { open: false };
      const click = { isTrusted: true, defaultPrevented: false };
      trackSampleOpen(click, details, track);
      details.open = true;
      vi.runAllTimers();
      expect(track).toHaveBeenCalledOnce();
      trackSampleOpen(click, details, track);
      details.open = false;
      vi.runAllTimers();
      trackSampleOpen({ ...click, isTrusted: false }, details, track);
      trackSampleOpen({ ...click, defaultPrevented: true }, details, track);
      details.open = true;
      vi.runAllTimers();
      expect(track).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends bounded destinations through the existing click tracker', async () => {
    const [layout, hero, spec] = await Promise.all([
      readShowcase('src/layouts/Layout.astro'),
      readShowcase('src/components/Hero.astro'),
      readShowcase('src/components/Spec.astro'),
    ]);

    expect(layout).toMatch(/appHealth\.track\(\s*name,\s*appHealthEventProperties/);
    expect(layout).toContain('handoffAppHealthNavigation(');
    expect(layout).toContain('shouldInterceptAppHealthNavigationClick(');
    expect(layout).toContain('data-app-health-project-ids={appHealthProjectIds}');
    expect(layout).toContain("CORE.map(({ id }) => id).join(',')");
    expect(hero).toContain('data-app-health-destination="project_directory"');
    expect(hero).toContain('data-app-health-destination={project.id}');
    expect(spec).toContain('data-app-health-destination="feedback_docs"');

    const helper = await readShowcase('src/data/app-health-attribution.ts');
    expect(helper).not.toContain("from './projects'");
    expect(helper).toContain('scheduleTimeout(navigateOnce, 800)');
  });
});

describe('App Health navigation handoff', () => {
  const ordinaryClick = {
    isAnchor: true,
    protocol: 'https:',
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    target: '',
    download: false,
  };

  it('intercepts only ordinary same-tab anchor clicks', () => {
    expect(shouldInterceptAppHealthNavigationClick(ordinaryClick)).toBe(true);
    for (const update of [
      { isAnchor: false },
      { protocol: 'mailto:' },
      { button: 1 },
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { target: '_blank' },
      { download: true },
    ]) {
      expect(shouldInterceptAppHealthNavigationClick({ ...ordinaryClick, ...update })).toBe(false);
    }
  });

  function scheduler() {
    const timers = new Map<number, () => void>();
    const cleared: number[] = [];
    let nextTimer = 1;
    return {
      schedule: (callback: () => void, delayMs: number) => {
        expect(delayMs).toBe(800);
        const timer = nextTimer++;
        timers.set(timer, callback);
        return timer;
      },
      clear: (timer: number) => {
        cleared.push(timer);
        timers.delete(timer);
      },
      fire: (timer: number) => {
        const callback = timers.get(timer);
        timers.delete(timer);
        callback?.();
      },
      cleared,
      timers,
    };
  }

  it('navigates after an accepted handoff and clears the cap timer', async () => {
    const time = scheduler();
    const navigate = vi.fn();
    const tracker = {
      marker: 'receiver',
      flushForNavigation(this: { marker: string }) {
        expect(this.marker).toBe('receiver');
        return Promise.resolve(true);
      },
    };

    handoffAppHealthNavigation(tracker, navigate, time.schedule, time.clear);
    await Promise.resolve();

    expect(navigate).toHaveBeenCalledOnce();
    expect(time.cleared).toEqual([1]);
  });

  it.each([
    ['legacy tracker', undefined],
    ['declined handoff', () => Promise.resolve(false)],
    ['rejected handoff', () => Promise.reject(new Error('synthetic'))],
    [
      'throwing handoff',
      () => {
        throw new Error('synthetic');
      },
    ],
  ])('uses the bounded legacy flush for a %s', async (_label, flushForNavigation) => {
    const time = scheduler();
    const navigate = vi.fn();
    const flush = vi.fn().mockResolvedValue(undefined);

    handoffAppHealthNavigation({ flush, flushForNavigation }, navigate, time.schedule, time.clear);
    await Promise.resolve();
    await Promise.resolve();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());

    expect(flush).toHaveBeenCalledOnce();
    expect(time.cleared).toEqual([1]);
  });

  it('navigates at the 800 ms cap once when the handoff remains pending', async () => {
    const time = scheduler();
    const navigate = vi.fn();
    let acceptHandoff!: (accepted: boolean) => void;

    handoffAppHealthNavigation(
      {
        flushForNavigation: () =>
          new Promise((resolve) => {
            acceptHandoff = resolve;
          }),
      },
      navigate,
      time.schedule,
      time.clear
    );
    time.fire(1);
    acceptHandoff(true);
    await Promise.resolve();

    expect(navigate).toHaveBeenCalledOnce();
    expect(time.cleared).toEqual([1]);
  });
});

describe('current product renders', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function setup(search = '', pathname = '/p/anchor') {
    vi.useFakeTimers();
    const trackOnNextBatch = vi.fn(() => false);
    const track = vi.fn();
    const flush = vi.fn();
    let intersect = (_ratio: number) => {};
    class Observer {
      constructor(callback: (entries: { intersectionRatio: number }[]) => void) {
        intersect = (intersectionRatio) => callback([{ intersectionRatio }]);
      }
      observe() {}
      disconnect() {}
    }
    const doc = Object.assign(new EventTarget(), {
      visibilityState: 'visible',
      querySelector: () => ({ isConnected: true, dataset: { currentProjectPath: '/p/anchor' } }),
    });
    const win = Object.assign(new EventTarget(), {
      location: { origin: 'https://sassmaker.com', pathname, search },
      setTimeout,
      clearTimeout,
      IntersectionObserver: Observer,
      appHealth: { trackOnNextBatch, track, flush },
    });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('window', Object.assign(win, { top: win }));
    vi.stubGlobal('IntersectionObserver', Observer);
    observeProjectDetail();
    return { win, doc, intersect, trackOnNextBatch, track, flush };
  }

  it('only offers a visible render once and never falls back to a metered call', () => {
    const { doc, intersect, trackOnNextBatch, track, flush } = setup('?note=private');
    intersect(1);
    vi.advanceTimersByTime(250);
    intersect(0);
    vi.runAllTimers();
    doc.visibilityState = 'hidden';
    intersect(1);
    vi.runAllTimers();
    expect(trackOnNextBatch).not.toHaveBeenCalled();
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.runAllTimers();
    intersect(1);
    vi.runAllTimers();
    expect(trackOnNextBatch.mock.calls).toEqual([['project_detail_viewed']]);
    expect(track).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
  });

  it.each([
    ['?fleet_qa=1', '/p/anchor'],
    ['?fleet_internal=1', '/p/anchor'],
    ['', '/p/other'],
  ])('excludes marked traffic or a mismatched route %s %s', (search, path) => {
    const { intersect, trackOnNextBatch } = setup(search, path);
    intersect(1);
    vi.runAllTimers();
    expect(trackOnNextBatch).not.toHaveBeenCalled();
  });

  it('cancels on navigation and tolerates an older tracker', () => {
    const first = setup();
    first.intersect(1);
    first.win.dispatchEvent(new Event('pagehide'));
    vi.runAllTimers();
    expect(first.trackOnNextBatch).not.toHaveBeenCalled();
    const next = setup();
    Reflect.deleteProperty(next.win.appHealth, 'trackOnNextBatch');
    next.intersect(1);
    vi.runAllTimers();
    expect(next.track).not.toHaveBeenCalled();
    expect(next.flush).not.toHaveBeenCalled();
  });
});
