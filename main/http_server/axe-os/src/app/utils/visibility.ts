import { Observable, filter, fromEvent, map, merge } from 'rxjs';

/**
 * True when a background tab can stop polling the miner. The miner's web server is tiny,
 * so a tab nobody is looking at should not keep it busy. The exception is a tab that
 * has desktop notifications switched on ("Notify me"): that tab must keep watching.
 */
export function pollingPaused(): boolean {
  try {
    return document.visibilityState === 'hidden' && localStorage.getItem('cfNotify') !== '1';
  } catch {
    return false;
  }
}

/** Emits each time the tab becomes visible again, so a poll can run straight away. */
export function becameVisible$(): Observable<void> {
  return fromEvent(document, 'visibilitychange').pipe(
    filter(() => document.visibilityState === 'visible'),
    map(() => undefined as void),
  );
}

export { merge };
