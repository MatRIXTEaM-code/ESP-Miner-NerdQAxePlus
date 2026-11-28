import { Injectable, NgZone } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

export type CfLinkState = 'live' | 'stale' | 'offline';

/**
 * Passive connection-health tracker for the CopyForge theme.
 *
 * It makes NO requests of its own: an HTTP interceptor reports the outcome of
 * the requests the UI already makes, so it adds zero load on the miner.
 * It also watches for other open tabs of this UI (BroadcastChannel) because
 * several tabs are a known cause of web-server freezes on the ESP32.
 */
@Injectable({ providedIn: 'root' })
export class CfHealthService {
  public readonly state$ = new BehaviorSubject<CfLinkState>('live');
  public readonly ageSec$ = new BehaviorSubject<number>(0);
  public readonly otherTabs$ = new BehaviorSubject<number>(0);
  public readonly notifyOn$ = new BehaviorSubject<boolean>(false);

  private lastOk = Date.now();
  private lastFail = 0;
  private readonly tabId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  private peers = new Map<string, number>();
  private bc?: BroadcastChannel;
  private started = false;

  constructor(private zone: NgZone) {
    try { this.notifyOn$.next(localStorage.getItem('cfNotify') === '1' && 'Notification' in window && Notification.permission === 'granted'); } catch { /* ignore */ }
  }

  /** Start timers once (called by the layout when CopyForge is active). */
  public start(): void {
    if (this.started) { return; }
    this.started = true;
    try {
      this.bc = new BroadcastChannel('nerdqaxe-ui-tabs');
      this.bc.onmessage = (e) => { if (e.data?.id && e.data.id !== this.tabId) { this.peers.set(e.data.id, Date.now()); } };
    } catch { /* BroadcastChannel unsupported */ }
    this.zone.runOutsideAngular(() => {
      setInterval(() => {
        try { this.bc?.postMessage({ id: this.tabId }); } catch { /* ignore */ }
      }, 5000);
      setInterval(() => this.tick(), 2000);
    });
  }

  /** Called by the interceptor. */
  public report(ok: boolean): void {
    if (ok) { this.lastOk = Date.now(); } else { this.lastFail = Date.now(); }
  }

  public toggleNotify(): void {
    if (this.notifyOn$.value) { this.setNotify(false); return; }
    if (!('Notification' in window)) { return; }
    Notification.requestPermission().then(p => this.zone.run(() => this.setNotify(p === 'granted')));
  }

  private setNotify(v: boolean): void {
    this.notifyOn$.next(v);
    try { localStorage.setItem('cfNotify', v ? '1' : '0'); } catch { /* ignore */ }
  }

  private tick(): void {
    const now = Date.now();
    for (const [id, t] of this.peers) { if (now - t > 12000) { this.peers.delete(id); } }
    const age = Math.round((now - this.lastOk) / 1000);
    const state: CfLinkState = this.lastFail > this.lastOk && age > 20 ? 'offline' : age > 90 ? 'offline' : age > 20 ? 'stale' : 'live';
    this.zone.run(() => {
      const prev = this.state$.value;
      this.ageSec$.next(age);
      if (prev !== state) {
        this.state$.next(state);
        if (state === 'offline' && this.notifyOn$.value) {
          try { new Notification('NerdQAxe++', { body: 'The miner stopped responding.' }); } catch { /* ignore */ }
        }
      }
      if (this.otherTabs$.value !== this.peers.size) { this.otherTabs$.next(this.peers.size); }
    });
  }
}
