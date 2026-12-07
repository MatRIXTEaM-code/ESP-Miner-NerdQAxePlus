import { fileName } from '../../utils/filename';
import { pollingPaused } from '../../utils/visibility';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { Subscription, firstValueFrom, timer } from 'rxjs';
import { SystemService } from '../../services/system.service';
import { tempUnit, tempVal } from '../../utils/units';

/** Full-screen, read-only status page for a spare tablet or TV. No controls, safe to leave on show. */
@Component({
  selector: 'app-wall',
  template: `
  <div class="wall" [class.dim]="dim" role="region" aria-label="Miner status">
    <a class="wall__close" href="#/pages/home" aria-label="Back to the dashboard">&times; {{ 'CF.CLOSE' | translate }}</a>
    <button type="button" class="wall__fs" (click)="toggleFullscreen()" aria-label="Toggle full screen">{{ (isFull ? 'CF.EXIT_FULL' : 'CF.FULL') | translate }}</button>
    <div class="wall__tools">
      <button type="button" (click)="toggleDim()" [attr.aria-pressed]="dim">{{ (dim ? 'CF.NORMAL' : 'CF.DIM') | translate }}</button>
      <button type="button" (click)="toggleClock()" [attr.aria-pressed]="clock">{{ (clock ? 'CF.HIDE_CLOCK' : 'CF.CLOCK') | translate }}</button>
      <button type="button" (click)="savePicture()">{{ 'CF.SAVE' | translate }}</button>
    </div>
    <div class="wall__clock" *ngIf="clock" aria-live="off">{{ now | date:'HH:mm' }}</div>
    <div class="wall__state" [class.off]="offline" aria-live="polite">{{ (offline ? 'CF.NO_DATA' : 'CF.LIVE') | translate }} <span>{{ host }}</span></div>
    <div class="wall__big">{{ ths | number:'1.2-2' }}<small> TH/s</small></div>
    <div class="wall__row">
      <div><b>{{ tv(temp) | number:'1.0-0' }}&deg;{{ tu() }}</b><span>ASIC</span></div>
      <div><b>{{ watts | number:'1.0-0' }} W</b><span>{{ 'CF.POWER' | translate }}</span></div>
      <div><b>{{ jth | number:'1.1-1' }}</b><span>J/TH</span></div>
      <div><b>{{ accepted | number:'1.0-0' }}</b><span>{{ 'CF.SHARES' | translate }}</span></div>
    </div>
    <div class="wall__foot">{{ pool }} &middot; {{ 'CF.UP' | translate }} {{ upDays }}d {{ upHours }}h &middot; {{ 'CF.BEST' | translate }} {{ best }}</div>
    <div class="wall__awake">{{ awake }}</div>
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
    .wall__fs { position: absolute; top: 1.5vmin; left: 2vmin; background: transparent; border: 1px solid #30363d; color: #8b98a5; font-size: 2vmin; padding: .6vmin 1.6vmin; cursor: pointer; }
    .wall.dim { filter: brightness(.35); }
    .wall__tools { position: absolute; top: 5vmin; left: 2vmin; display: flex; gap: 1vmin; }
    .wall__tools button { background: transparent; border: 1px solid #30363d; color: #8b98a5; font-size: 2vmin; padding: .6vmin 1.6vmin; cursor: pointer; }
    .wall__clock { position: absolute; top: 1.5vmin; left: 50%; transform: translateX(-50%); font-size: 5vmin; color: #8b98a5; letter-spacing: .1em; }
    .wall__awake { position: absolute; bottom: 1.5vmin; color: #8b98a5; font-size: 1.8vmin; }
    .wall__foot { margin-top: 6vmin; color: #8b98a5; font-size: 2.6vmin; }
  `],
})
export class WallComponent implements OnInit, OnDestroy {
  public tv = tempVal;
  public tu = tempUnit;
  public ths = 0; public temp = 0; public watts = 0; public jth = 0; public accepted = 0;
  public pool = ''; public host = ''; public best = ''; public upDays = 0; public upHours = 0;
  public offline = false;
  public isFull = false;
  public now = new Date();
  public dim = WallComponent.flag('cfWallDim');
  public clock = WallComponent.flag('cfWallClock');
  private static flag(k: string): boolean { try { return localStorage.getItem(k) === '1'; } catch { return false; } }
  private static setFlag(k: string, v: boolean): void { try { localStorage.setItem(k, v ? '1' : '0'); } catch { /* ignore */ } }
  public toggleDim(): void { this.dim = !this.dim; WallComponent.setFlag('cfWallDim', this.dim); }
  public toggleClock(): void { this.clock = !this.clock; WallComponent.setFlag('cfWallClock', this.clock); }
  /** Draws the current numbers on a canvas in this browser and downloads it. Nothing is uploaded. */
  public savePicture(): void {
    const c = document.createElement('canvas'); c.width = 1200; c.height = 630;
    const g = c.getContext('2d'); if (!g) { return; }
    g.fillStyle = '#0b0f14'; g.fillRect(0, 0, 1200, 630);
    g.fillStyle = '#26d4ff'; g.font = '700 190px system-ui, sans-serif'; g.textAlign = 'center';
    g.fillText(this.ths.toFixed(2) + ' TH/s', 600, 290);
    g.fillStyle = '#e6edf3'; g.font = '700 64px system-ui, sans-serif';
    g.fillText(this.watts.toFixed(0) + ' W   ' + this.jth.toFixed(1) + ' J/TH   ' + this.tv(this.temp).toFixed(0) + ' \u00b0' + this.tu(), 600, 420);
    g.fillStyle = '#8b98a5'; g.font = '36px system-ui, sans-serif';
    g.fillText(this.accepted.toLocaleString('en-GB') + ' shares   up ' + this.upDays + 'd ' + this.upHours + 'h   best ' + this.best, 600, 500);
    g.fillText(new Date().toLocaleString('en-GB'), 600, 580);
    const a = document.createElement('a'); a.download = fileName('wall', 'png'); a.href = c.toDataURL('image/png'); a.click();
  }
  public awake = '';
  private wakeLock: any = null;
  private video?: HTMLVideoElement;
  private onVis = () => { if (document.visibilityState === 'visible') { this.keepAwake(); } };
  private onFs = () => { this.isFull = !!document.fullscreenElement; };
  private sub?: Subscription;
  constructor(private system: SystemService) { }
  ngOnInit(): void {
    this.sub = timer(0, 3000).subscribe(() => { this.now = new Date(); if (!pollingPaused()) { this.poll(); } });
    document.addEventListener('visibilitychange', this.onVis);
    document.addEventListener('fullscreenchange', this.onFs);
    // Browsers only start video after a touch or click on some devices, so retry on the first one.
    document.addEventListener('pointerdown', this.onVis, { once: true });
    this.keepAwake();
  }
  ngOnDestroy(): void {
    this.sub?.unsubscribe();
    document.removeEventListener('visibilitychange', this.onVis);
    document.removeEventListener('fullscreenchange', this.onFs);
    document.removeEventListener('pointerdown', this.onVis);
    try { this.wakeLock?.release(); } catch { /* ignore */ }
    if (this.video) { try { this.video.pause(); this.video.remove(); } catch { /* ignore */ } }
    try { if (document.fullscreenElement) { document.exitFullscreen(); } } catch { /* ignore */ }
  }
  toggleFullscreen(): void {
    try {
      if (document.fullscreenElement) { document.exitFullscreen(); } else { document.documentElement.requestFullscreen(); }
    } catch { /* not supported */ }
  }
  /** Keep the screen on: the real Wake Lock where the browser allows it (HTTPS only), else a tiny silent looping video. */
  private async keepAwake(): Promise<void> {
    try {
      const nav: any = navigator;
      if (nav.wakeLock && window.isSecureContext) {
        this.wakeLock = await nav.wakeLock.request('screen');
        this.awake = 'screen kept awake';
        return;
      }
    } catch { /* fall through to the video method */ }
    try {
      if (!this.video) {
        const v = document.createElement('video');
        v.setAttribute('muted', ''); v.muted = true; v.setAttribute('playsinline', ''); v.loop = true;
        v.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0.01;pointer-events:none;left:0;bottom:0';
        const mp4 = document.createElement('source'); mp4.src = 'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAANjbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAB9AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAo10cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAB9AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAfQAABAAAABAAAAAAIFbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAgABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABsG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAXBzdGJsAAAAwHN0c2QAAAAAAAAAAQAAALBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFUxhdmM2MC4zMS4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANmF2Y0MBZAAK/+EAGWdkAAqscgRewEQAAAMABAAAAwAQPEiWEYABAAZo6EOyyLD9+PgAAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAC9gAAAvYAAAAGHN0dHMAAAAAAAAAAQAAAAQAACAAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAoY3R0cwAAAAAAAAADAAAAAQAAQAAAAAABAACAAAAAAAIAACAAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAEAAAAAQAAACRzdHN6AAAAAAAAAAAAAAAEAAAC0gAAAAwAAAAMAAAADAAAABRzdGNvAAAAAAAAAAEAAAOTAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2MC4xNi4xMDAAAAAIZnJlZQAAAv5tZGF0AAACvAYF//+43EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NCByMzEwOCAzMWUxOWY5IC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyMyAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTE2IGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMzMgbWU9dW1oIHN1Ym1lPTEwIHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MjQgY2hyb21hX21lPTEgdHJlbGxpcz0yIDh4OGRjdD0xIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgc3RpdGNoYWJsZT0xIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz04IGJfcHlyYW1pZD0yIGJfYWRhcHQ9MiBiX2JpYXM9MCBkaXJlY3Q9MyB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTIgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD02MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTQwLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAOZYiBAA///vHc8Cma5dkAAAAIQZoIbYifhoAAAAAIQZ4QJxF/2oEAAAAIAZ4YTUif24A='; mp4.type = 'video/mp4';
        const webm = document.createElement('source'); webm.src = 'data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAInEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggIR7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECfQAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYgYs9nj3LTnJJyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhB3NZQDgibCBELqBEJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYgYs9nj3LTnJGfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDIuMDAwMDAwMDAwAB9DtnXt54EAo6OBAACAEAIAnQEqEAAQAABHCIWFiIWEiAICAAwNYAD+/6tQgKOVgQH0ALEBAAEQEAAYABhYL/QACAAAo5WBA+gAsQEAARAQABgAGFgv9AAIAACjlYEF3ACxAQABEBAAGAAYWC/0AAgAABxTu2uRu4+zgQC3iveBAfGCAZ/wgQM='; webm.type = 'video/webm';
        v.appendChild(mp4); v.appendChild(webm);
        document.body.appendChild(v);
        this.video = v;
      }
      await this.video.play();
      this.awake = 'screen kept awake';
    } catch { this.awake = 'tap the screen once to keep it awake'; }
  }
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
