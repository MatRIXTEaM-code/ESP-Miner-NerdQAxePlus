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
  /** Latest input voltage (V) and ASIC hardware-error share (%), taken from the UI's own dashboard polls. */
  public readonly vin$ = new BehaviorSubject<number>(0);
  public readonly hwErr$ = new BehaviorSubject<number>(0);
  /** How many % worse than the Lab's own measurement the miner is now (0 = fine or no reference). */
  public readonly drift$ = new BehaviorSubject<number>(0);
  private driftCount = 0;
  /** Minutes without a new accepted share while the miner is drawing power (0 = fine). Counted while this page is open. */
  public readonly stall$ = new BehaviorSubject<number>(0);
  private lastShares = -1;
  private lastShareAt = Date.now();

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

  /** Called by the interceptor with each dashboard response (no extra requests). */
  public reportDashboard(d: any): void {
    try {
      const vin = Number(d?.power?.voltage) || 0;
      if (vin !== this.vin$.value) { this.vin$.next(vin); }
      let v = 0, e = 0;
      for (const c of d?.performance?.chips || []) { v += Number(c.hashRate) || 0; e += Number(c.errorHashRate) || 0; }
      const hw = v + e > 0 ? (e / (v + e)) * 100 : 0;
      if (Math.abs(hw - this.hwErr$.value) > 0.05) { this.hwErr$.next(hw); }
      this.checkDrift(d);
      this.checkStall(d);
    } catch { /* ignore */ }
  }

  /** Flatline: power is being drawn but no new share has been accepted for 8+ minutes. */
  private checkStall(d: any): void {
    const shares = Number(d?.performance?.sharesAccepted);
    const watts = Number(d?.power?.watts) || 0;
    const now = Date.now();
    if (!Number.isFinite(shares) || watts < 20 || shares !== this.lastShares) {
      this.lastShares = Number.isFinite(shares) ? shares : -1;
      this.lastShareAt = now;
      if (this.stall$.value) { this.stall$.next(0); }
      return;
    }
    const min = Math.floor((now - this.lastShareAt) / 60000);
    const out = min >= 8 ? min : 0;
    if (out !== this.stall$.value) { this.stall$.next(out); }
  }

  /** Compare live J/TH (1 h average) with the Lab's best matching measurement. Needs ~1 h of uptime and 30 bad polls in a row. */
  private checkDrift(d: any): void {
    const watts = Number(d?.power?.watts) || 0, th = (Number(d?.performance?.hashRate1h) || 0) / 1000;
    const freq = Number(d?.performance?.frequency) || 0, mv = (Number(d?.power?.coreVoltageActual) || 0) * 1000;
    const up = Number(d?.system?.uptime) || 0;
    let ref = 0;
    try {
      const rs: any[] = JSON.parse(localStorage.getItem('cfLabResults') || '[]');
      const m = rs.filter(r => r && r.jth > 0 && r.freq === freq && Math.abs(r.volt - mv) <= 10 && r.lossPct < 3 && (r.rejPct || 0) < 1);
      if (m.length) { ref = Math.min(...m.map(r => r.jth)); }
    } catch { /* ignore */ }
    if (!ref || !watts || th <= 0 || up < 3900) { this.driftCount = 0; if (this.drift$.value) { this.drift$.next(0); } return; }
    const pct = (watts / th / ref - 1) * 100;
    this.driftCount = pct > 4 ? this.driftCount + 1 : 0;
    const out = this.driftCount >= 30 ? pct : 0;
    if (Math.abs(out - this.drift$.value) > 0.5) { this.drift$.next(out); }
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
