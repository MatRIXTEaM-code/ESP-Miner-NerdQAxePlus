import { Component, OnDestroy, OnInit } from '@angular/core';
import { Subscription, firstValueFrom, timer } from 'rxjs';
import { SystemService } from '../../services/system.service';

/** Full-screen, read-only status page for a spare tablet or TV. No controls, safe to leave on show. */
@Component({
  selector: 'app-wall',
  template: `
  <div class="wall" role="region" aria-label="Miner status">
    <a class="wall__close" href="#/pages/home" aria-label="Back to the dashboard">&times; close</a>
    <div class="wall__state" [class.off]="offline">{{ offline ? 'NO DATA' : 'LIVE' }} <span>{{ host }}</span></div>
    <div class="wall__big">{{ ths | number:'1.2-2' }}<small> TH/s</small></div>
    <div class="wall__row">
      <div><b>{{ temp | number:'1.0-0' }}&deg;C</b><span>ASIC</span></div>
      <div><b>{{ watts | number:'1.0-0' }} W</b><span>power</span></div>
      <div><b>{{ jth | number:'1.1-1' }}</b><span>J/TH</span></div>
      <div><b>{{ accepted | number:'1.0-0' }}</b><span>shares</span></div>
    </div>
    <div class="wall__foot">{{ pool }} &middot; up {{ upDays }}d {{ upHours }}h &middot; best {{ best }}</div>
  </div>`,
  styles: [`
    .wall { position: fixed; inset: 0; z-index: 99999; background: #0b0f14; color: #e6edf3; display: flex; flex-direction: column;
            align-items: center; justify-content: center; text-align: center; font-family: system-ui, sans-serif; padding: 2vmin; }
    .wall__close { position: absolute; top: 1.5vmin; right: 2vmin; color: #8b98a5; font-size: 2.2vmin; text-decoration: none; }
    .wall__state { font-size: 3vmin; letter-spacing: .2em; color: #34d399; margin-bottom: 2vmin; }
    .wall__state.off { color: #f59e0b; }
    .wall__state span { color: #8b98a5; letter-spacing: normal; margin-left: 1.5vmin; }
    .wall__big { font-size: 20vmin; font-weight: 700; line-height: 1; color: #26d4ff; }
    .wall__big small { font-size: 6vmin; color: #8b98a5; }
    .wall__row { display: flex; gap: 6vmin; margin-top: 6vmin; flex-wrap: wrap; justify-content: center; }
    .wall__row div { display: flex; flex-direction: column; align-items: center; gap: 1.2vmin; }
    .wall__row b { display: block; font-size: 8vmin; line-height: 1.1; }
    .wall__row span { display: block; line-height: 1.2; color: #8b98a5; font-size: 2.6vmin; text-transform: uppercase; letter-spacing: .15em; }
    .wall__foot { margin-top: 6vmin; color: #8b98a5; font-size: 2.6vmin; }
  `],
})
export class WallComponent implements OnInit, OnDestroy {
  public ths = 0; public temp = 0; public watts = 0; public jth = 0; public accepted = 0;
  public pool = ''; public host = ''; public best = ''; public upDays = 0; public upHours = 0;
  public offline = false;
  private sub?: Subscription;
  constructor(private system: SystemService) { }
  ngOnInit(): void { this.sub = timer(0, 3000).subscribe(() => this.poll()); }
  ngOnDestroy(): void { this.sub?.unsubscribe(); }
  private async poll(): Promise<void> {
    try {
      const d: any = await firstValueFrom(this.system.getDashboardV2WithSpan());
      this.ths = (Number(d?.performance?.hashRate) || 0) / 1000;
      this.temp = Number(d?.thermal?.asicTemp) || 0;
      this.watts = Number(d?.power?.watts) || 0;
      this.jth = this.ths > 0 ? this.watts / this.ths : 0;
      this.accepted = Number(d?.performance?.sharesAccepted) || 0;
      const p = (d?.stratum?.pools || []).find((x: any) => x.active) || (d?.stratum?.pools || [])[0];
      this.pool = p?.host || '';
      const b = Number(d?.performance?.bestSessionDiff) || 0;
      this.best = b >= 1e9 ? (b / 1e9).toFixed(2) + 'G' : b >= 1e6 ? (b / 1e6).toFixed(2) + 'M' : b >= 1e3 ? (b / 1e3).toFixed(1) + 'K' : String(b);
      const up = Number(d?.system?.uptime) || 0;
      this.upDays = Math.floor(up / 86400); this.upHours = Math.floor((up % 86400) / 3600);
      this.host = location.hostname;
      this.offline = false;
    } catch { this.offline = true; }
  }
}
