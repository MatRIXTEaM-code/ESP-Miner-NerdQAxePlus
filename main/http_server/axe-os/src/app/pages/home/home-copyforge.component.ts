import { ChangeDetectionStrategy, Component } from '@angular/core';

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
}
