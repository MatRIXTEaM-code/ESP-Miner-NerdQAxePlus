import { ChangeDetectionStrategy, ChangeDetectorRef, Component, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { SystemService } from '../../services/system.service';

import { CfHealthService } from '../../services/cf-health.service';
import { CfPrefsService } from '../../services/cf-prefs.service';
import { tempUnit, tempVal } from '../../utils/units';

import { IDashboardV2 } from '../../models/IDashboardV2';
import { HomeGaiaComponent } from './home-gaia.component';

/**
 * Dashboard for the "CopyForge" theme: HUD-style panels (corner brackets,
 * uppercase titles with right-aligned tags, segmented bars, ring gauges).
 *
 * Reuses all data handling and the gauge/range helpers from HomeGaiaComponent;
 * only the template, styles and chart colours differ.
 */
@Component({
  selector: 'app-home-copyforge',
  templateUrl: './home-copyforge.component.html',
  styleUrls: ['./home.component.scss', './home-copyforge.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HomeCopyForgeComponent extends HomeGaiaComponent {
  private readonly cfHealth = inject(CfHealthService);
  private readonly cfPrefsSvc = inject(CfPrefsService);
  private readonly cfSystem = inject(SystemService);
  private readonly cfCdr = inject(ChangeDetectorRef);
  /** ASIC fan target temperature in °C, only while the fan runs in PID (auto) mode. */
  public asicTarget: number | null = null;
  override ngOnInit(): void {
    super.ngOnInit();
    this.loadAsicTarget();
  }
  private async loadAsicTarget(): Promise<void> {
    try {
      const s = await firstValueFrom(this.cfSystem.getSettingsV2());
      const f = s?.fans?.[0];
      const t = Number(f?.pid?.targetTemp);
      this.asicTarget = f && f.mode === 2 && t > 0 ? t : null;
      this.cfCdr.markForCheck();
    } catch { /* settings not readable: no marker */ }
  }
  /** Angle (0..270) of a value on the ring gauge. */
  public tickDeg(v: number, min: number, max: number): number {
    const p = Math.max(0, Math.min(1, (v - min) / ((max - min) || 1)));
    return 270 * p;
  }
  /** Temperature display helpers (°C or °F by the user's choice). */
  public tv = tempVal;
  public tu = tempUnit;

  /** Setup checklist: each item ticks itself from data the UI already has. */
  public setupItems(_info: IDashboardV2): { ok: boolean; text: string; link: string }[] {
    const poolOk = !!this.getPoolInfo()?.connected;
    let notify = false; try { notify = localStorage.getItem('cfNotify') === '1'; } catch { /* ignore */ }
    return [
      { ok: poolOk, text: 'CF.POOL', link: '/pages/settings' },
      { ok: this.cfHealth.backupFresh(), text: 'CF.BACKUP', link: '/pages/settings' },
      { ok: notify, text: 'CF.NOTIFY', link: '' },
      { ok: this.cfHealth.timezoneOk(), text: 'CF.TZ', link: '/pages/settings' },
    ];
  }
  public setupOpen(info: IDashboardV2): boolean {
    return !this.cfPrefsSvc.value.setupHidden && this.setupItems(info).some(i => !i.ok);
  }
  /** True when the user switched this dashboard panel off in Settings. */
  /** A fan channel that has never turned is treated as not fitted (one-fan units) and hidden; once it has turned it always shows, so a failed fan is never hidden. */
  public fanFitted(i: number, rpm: number): boolean {
    const key = 'cfFanSeen' + i;
    try {
      if ((Number(rpm) || 0) > 0) { localStorage.setItem(key, '1'); return true; }
      return localStorage.getItem(key) === '1';
    } catch { return (Number(rpm) || 0) > 0; }
  }
  public hid(id: string): boolean { return (this.cfPrefsSvc.value.hiddenPanels || []).includes(id); }
  public hideSetup(): void { this.cfPrefsSvc.set('setupHidden', true); }
  // Fan channels that have ever reported a speed signal. A channel that never has is
  // shown as "no fan detected" (single-fan boards still report two channels).
  private fanTachSeen = new Set<number>();
  public fanSub(i: number, percent: any, rpm: any): string {
    if ((Number(rpm) || 0) > 0) { this.fanTachSeen.add(i); }
    if (this.shouldShowFanRpm(percent, rpm)) { return (Math.round(Number(rpm))).toLocaleString('en-GB') + ' RPM'; }
    return this.fanTachSeen.has(i) ? '— RPM' : 'no fan detected';
  }

  protected override get hashrateColor(): string { return '#22d3ee'; }
  protected override get asicChartColor(): string { return '#f59e0b'; }
  protected override get vregChartColor(): string { return '#34d399'; }
  protected override get fillTemperatureAreas(): boolean { return false; }

  /** Percentage (0..100) of `value` inside [min,max]. */
  public barPct(value: number, min: number, max: number): number {
    const span = (Number(max) || 0) - (Number(min) || 0);
    if (span <= 0) { return 0; }
    return Math.max(0, Math.min(100, ((Number(value) - Number(min)) / span) * 100));
  }

  /** Status level for a bar: ok < 70, warn < 90, crit >= 90 (% full). */
  public level(pct: number): 'ok' | 'warn' | 'crit' {
    return pct >= 90 ? 'crit' : pct >= 70 ? 'warn' : 'ok';
  }

  // ── Insights: block odds, running cost, share health (all estimates) ──

  private static readonly TWO32 = 4294967296;
  private static readonly YEAR_S = 365.25 * 86400;

  public price = HomeCopyForgeComponent.readNum('cfPrice', 0.25);
  public currency = HomeCopyForgeComponent.readStr('cfCur', '£');
  /** Daily standing charge in pence (a fixed cost, paid whether or not the miner runs). */
  public standingPence = HomeCopyForgeComponent.readNum('cfStanding', 0);
  /** PSU efficiency in percent: wall power = board power / this. Estimate, not a measurement. */
  public psuEff = HomeCopyForgeComponent.readNum('cfPsuEff', 90);
  public setPsu(v: any): void { const n = Number(v); if (n >= 50 && n <= 100) { this.psuEff = n; try { localStorage.setItem('cfPsuEff', String(n)); } catch { /* ignore */ } } }
  public wallWatts(info: IDashboardV2): number { return (Number(info.power.watts) || 0) / Math.max(0.5, this.psuEff / 100); }

  private static readNum(k: string, d: number): number {
    try { const v = Number(localStorage.getItem(k)); return v > 0 ? v : d; } catch { return d; }
  }
  private static readStr(k: string, d: string): string {
    try { return localStorage.getItem(k) || d; } catch { return d; }
  }
  public setPrice(v: string | number): void {
    const n = Number(v);
    if (n >= 0) { this.price = n; try { localStorage.setItem('cfPrice', String(n)); } catch { /* ignore */ } }
  }
  public setStanding(v: string | number): void {
    const n = Number(v);
    if (n >= 0) { this.standingPence = n; try { localStorage.setItem('cfStanding', String(n)); } catch { /* ignore */ } }
  }
  /** Standing charge per day in currency units (pence -> pounds). */
  public get standingPerDay(): number { return this.standingPence / 100; }
  public setCurrency(v: string): void {
    this.currency = (v || '£').slice(0, 3);
    try { localStorage.setItem('cfCur', this.currency); } catch { /* ignore */ }
  }

  /** Current network difficulty (from the pool or the latest block header), 0 if unknown. */
  public netDiff(info: IDashboardV2): number {
    return Number(this.getPoolInfo().networkDifficulty) || Number(info.coinbase?.blockHeaders?.[0]?.networkDifficulty) || 0;
  }
  private hs(info: IDashboardV2): number { return (Number(info.performance.hashRate) || 0) * 1e9; }

  /** Probability (%) of finding at least one block within `seconds` at the current hashrate. */
  public blockChancePct(info: IDashboardV2, seconds: number): number {
    const d = this.netDiff(info), h = this.hs(info);
    if (d <= 0 || h <= 0) { return 0; }
    return -Math.expm1(-seconds * h / (d * HomeCopyForgeComponent.TWO32)) * 100;
  }
  public expectedYears(info: IDashboardV2): number {
    const d = this.netDiff(info), h = this.hs(info);
    return d > 0 && h > 0 ? (d * HomeCopyForgeComponent.TWO32) / h / HomeCopyForgeComponent.YEAR_S : 0;
  }
  public get yearSeconds(): number { return HomeCopyForgeComponent.YEAR_S; }
  public bestVsNetPct(info: IDashboardV2): number {
    const d = this.netDiff(info);
    return d > 0 ? (Number(info.performance.bestDiff) / d) * 100 : 0;
  }
  public fmtYears(y: number): string {
    if (!y) { return 'n/a'; }
    return y >= 1e6 ? (y / 1e6).toFixed(1) + ' M years' : y >= 1000 ? Math.round(y).toLocaleString() + ' years' : y.toFixed(1) + ' years';
  }
  public fmtPct(p: number): string {
    return p >= 1 ? p.toFixed(1) + '%' : p >= 0.001 ? p.toFixed(4) + '%' : p > 0 ? '<0.001%' : 'n/a';
  }

  public costPerDay(info: IDashboardV2): number { return this.wallWatts(info) / 1000 * 24 * this.price; }
  public sessionKwh(info: IDashboardV2): number { return this.wallWatts(info) * (Number(info.system.uptime) || 0) / 3.6e6; }

  public acceptedPerHour(info: IDashboardV2): number {
    const h = (Number(info.system.uptime) || 0) / 3600;
    return h > 0.01 ? (Number(info.performance.sharesAccepted) || 0) / h : 0;
  }
  public stabilityPct(info: IDashboardV2): number {
    const h1 = Number(info.performance.hashRate1h) || 0, m1 = Number(info.performance.hashRate1m) || 0;
    return h1 > 0 ? Math.abs(m1 - h1) / h1 * 100 : 0;
  }
  public stabilityLabel(p: number): string { return p < 3 ? 'Steady' : p < 8 ? 'Variable' : 'Unstable'; }
  public stabilityTone(p: number): 'ok' | 'warn' | 'crit' { return p < 3 ? 'ok' : p < 8 ? 'warn' : 'crit'; }
}
