import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { CfPrefsService } from './cf-prefs.service';

export interface CfRetarget {
  progressPercent: number;
  difficultyChange: number;     // expected change at the next retarget, %
  remainingBlocks: number;
  remainingTime: number;        // ms
  estimatedRetargetDate: number; // ms since epoch
}

/**
 * Optional market data, fetched by the BROWSER (never by the miner) and only when the user turns it on
 * in Settings. Uses plain fetch so these outside requests never count as miner traffic.
 */
@Injectable({ providedIn: 'root' })
export class CfMarketService {
  public readonly prices$ = new BehaviorSubject<Record<string, number> | null>(null);
  public readonly retarget$ = new BehaviorSubject<CfRetarget | null>(null);
  /** Bitcoin's current network difficulty, used to spot a pool that is not mining Bitcoin */
  public readonly btcDiff$ = new BehaviorSubject<number>(0);
  public readonly failed$ = new BehaviorSubject<boolean>(false);
  private timer?: any;
  private base = 'https://mempool.space';
  private baseKnown = false;

  constructor(private prefs: CfPrefsService) {
    this.prefs.prefs$.subscribe(p => (p.market ? this.start() : this.stop()));
  }

  private start(): void {
    if (this.timer) { return; }
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 5 * 60 * 1000);
  }

  private stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }

  private async refresh(): Promise<void> {
    try {
      if (!this.baseKnown) {
        try {
          const s = await (await fetch('/api/v2/settings')).json();
          if (s?.mempoolCustom && typeof s.mempoolUrl === 'string' && /^https?:\/\//.test(s.mempoolUrl)) { this.base = s.mempoolUrl.replace(/\/+$/, ''); }
          this.baseKnown = true;
        } catch { /* keep default */ }
      }
      const [p, r] = await Promise.all([
        fetch(`${this.base}/api/v1/prices`).then(x => x.json()),
        fetch(`${this.base}/api/v1/difficulty-adjustment`).then(x => x.json()),
      ]);
      if (p && typeof p === 'object') { this.prices$.next(p); }
      if (r && typeof r.progressPercent === 'number') { this.retarget$.next(r as CfRetarget); }
      try {
        const b = await (await fetch(`${this.base}/api/v1/blocks`)).json();
        const d = Array.isArray(b) ? Number(b[0]?.difficulty) : 0;
        if (d > 0) { this.btcDiff$.next(d); }
      } catch { /* optional check */ }
      this.failed$.next(false);
    } catch {
      this.failed$.next(true);
    }
  }
}
