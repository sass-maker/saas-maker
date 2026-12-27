export type AppHealthTrafficClass = 'qa' | 'internal' | 'unknown';

export interface AppHealthNavigationTracker {
  flush?: () => Promise<unknown>;
  flushForNavigation?: () => Promise<boolean>;
}

// A brief visible render qualifies once per document. Never start or flush a batch.
export function observeProjectDetail() {
  const title = document.querySelector<HTMLElement>('h1[data-current-project-path]');
  if (!title || window.top !== window || !window.IntersectionObserver) return;
  const { origin, pathname, search } = window.location;
  const params = new URLSearchParams(search);
  if (
    origin !== 'https://sassmaker.com' ||
    pathname !== title.dataset.currentProjectPath ||
    params.has('fleet_qa') ||
    params.has('fleet_internal') ||
    navigator.doNotTrack === '1' ||
    (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl
  )
    return;

  let stopped = false;
  let visible = false;
  let timer: number | undefined;
  const observer = new IntersectionObserver(
    (entries) => {
      if (stopped) return;
      const entry = entries[entries.length - 1];
      visible = !!entry && entry.intersectionRatio > 0;
      qualify();
    },
    { threshold: 0.01 }
  );
  function stop() {
    stopped = true;
    window.clearTimeout(timer);
    observer.disconnect();
    document.removeEventListener('visibilitychange', qualify);
    window.removeEventListener('pagehide', stop);
  }
  function qualify() {
    window.clearTimeout(timer);
    if (!visible || document.visibilityState !== 'visible') return;
    timer = window.setTimeout(() => {
      stop();
      if (!title?.isConnected || document.visibilityState !== 'visible') return;
      const tracker = (
        window as Window & {
          appHealth?: { trackOnNextBatch?: (name: string) => boolean };
        }
      ).appHealth;
      tracker?.trackOnNextBatch?.('project_detail_viewed');
    }, 300);
  }
  document.addEventListener('visibilitychange', qualify);
  window.addEventListener('pagehide', stop);
  observer.observe(title);
}

export interface AppHealthNavigationClick {
  isAnchor: boolean;
  protocol: string;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  target: string;
  download: boolean;
}

// Summary clicks precede the native toggle. Count only a completed user open.
export function trackSampleOpen(
  event: Pick<Event, 'isTrusted' | 'defaultPrevented'>,
  details: Pick<HTMLDetailsElement, 'open'>,
  track: () => void
) {
  if (!event.isTrusted || details.open) return;
  setTimeout(() => {
    if (!event.defaultPrevented && details.open) track();
  }, 0);
}

export function shouldInterceptAppHealthNavigationClick(click: AppHealthNavigationClick) {
  return (
    click.isAnchor &&
    (click.protocol === 'https:' || click.protocol === 'http:') &&
    click.button === 0 &&
    !click.metaKey &&
    !click.ctrlKey &&
    !click.shiftKey &&
    !click.altKey &&
    click.target !== '_blank' &&
    !click.download
  );
}

export function handoffAppHealthNavigation(
  appHealth: AppHealthNavigationTracker,
  navigate: () => void,
  scheduleTimeout: (callback: () => void, delayMs: number) => number,
  clearTimeout: (timer: number) => void
) {
  let navigated = false;
  let navigationTimeout: number | undefined;
  const navigateOnce = () => {
    if (navigated) return;
    navigated = true;
    if (navigationTimeout !== undefined) clearTimeout(navigationTimeout);
    navigate();
  };
  const flushWithTimeout = () => {
    if (navigated) return;
    Promise.resolve(appHealth.flush?.())
      .catch(() => {})
      .finally(navigateOnce);
  };

  navigationTimeout = scheduleTimeout(navigateOnce, 800);
  try {
    const handoff = appHealth.flushForNavigation?.();
    if (!handoff) {
      flushWithTimeout();
      return;
    }
    void Promise.resolve(handoff).then((accepted) => {
      if (navigated) return;
      if (accepted) navigateOnce();
      else flushWithTimeout();
    }, flushWithTimeout);
  } catch {
    flushWithTimeout();
  }
}

const fixedDestinations = new Set(['project_directory', 'feedback_docs']);

function declaredMarker(search: string, key: 'fleet_qa' | 'fleet_internal') {
  const values = new URLSearchParams(search).getAll(key);
  if (values.length === 0) return { present: false, valid: false };
  return { present: true, valid: values.length === 1 && values[0] === '1' };
}

export function appHealthEventProperties(
  search: string,
  destinationId: string | null,
  projectIds: readonly string[]
) {
  const qa = declaredMarker(search, 'fleet_qa');
  const internal = declaredMarker(search, 'fleet_internal');
  const ambiguous = (qa.present && !qa.valid) || (internal.present && !internal.valid);
  const trafficClass: AppHealthTrafficClass =
    ambiguous || qa.valid === internal.valid ? 'unknown' : qa.valid ? 'qa' : 'internal';
  const properties: Record<string, string> = { traffic_class: trafficClass };

  if (
    destinationId &&
    (fixedDestinations.has(destinationId) || projectIds.includes(destinationId))
  ) {
    properties.destination_id = destinationId;
  }
  return properties;
}
