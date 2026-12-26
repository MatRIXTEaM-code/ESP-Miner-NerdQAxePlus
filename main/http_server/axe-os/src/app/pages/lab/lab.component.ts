import { fileName } from '../../utils/filename';
import { readChanges } from '../../utils/change-log';
import { MAINT_TASKS, MaintTask, daysLeft, intervalDays, saveMaint, startMaint } from '../../utils/maintenance';
import { pollingPaused } from '../../utils/visibility';
import { Component, OnDestroy, OnInit } from '@angular/core';
import { NbToastrService } from '@nebular/theme';
import { Subscription, filter, firstValueFrom, timer } from 'rxjs';
import { SystemService } from '../../services/system.service';
import { hwErrPctOf, CfLabService, LabConfig, LabMode, LabPreset, LabResult, LabState, LAB_PRESETS, LabStart } from '../../services/cf-lab.service';
import { IDashboardV2 } from '../../models/IDashboardV2';
import { CfMarketService } from '../../services/cf-market.service';
import { CfHealthService } from '../../services/cf-health.service';
import { CfPrefsService } from '../../services/cf-prefs.service';
import { CfHistoryService, CfHistPoint } from '../../services/cf-history.service';
import { Snap, CompareRow, snapFromDash, compareSnaps, burnIn, BurnCheck, jth, serviceVerdict, ServiceVerdict } from '../../utils/service';
import { fmtDiff } from '../../utils/format-diff';

@Component({
  selector: 'app-lab',
  templateUrl: './lab.component.html',
  styleUrls: ['./lab.component.scss'],
})
export class LabComponent implements OnInit, OnDestroy {
  public dash?: IDashboardV2;
  public offline = false;
  public start?: LabStart;
  public defaults = { freq: 0, volt: 0 };
  public state!: LabState;
  public results: LabResult[] = [];
  public pending: { freq: number; volt: number } | null = null;
  public now = Date.now();
  public presets = LAB_PRESETS;
  public presetKeys: LabPreset[] = ['quick', 'standard', 'thorough'];
  public psuEff = 90;   // only used for money figures; J/TH is board power
  public price = 0.25;
  public psuRated = 0;   // PSU label rating in watts (0 = unknown)
  public psuWall = 0;    // wall-meter reading in watts (0 = not measured)
  public currency = '£';
  public heatPrice = 0;   // what a kWh of heat from your normal heating costs; 0 = ignore
  public cfg: LabConfig = { mode: 'voltage', stepMv: 10, floorMv: 0, stepMhz: 25, floorMhz: 0, preset: 'standard', tempLimit: 66 };
  public busy = false;
  public otpOn = false;
  public schedOn = false;
  public fanAuto = true;

  // saved profiles (kept in this browser) and the eco window (kept on the miner)
  public profiles: { name: string; freq: number; volt: number }[] = [];
  public newName = '';
  public tariff = { on: false, offPrice: 0, start: '00:30', end: '05:30' };   // off-peak rate; the normal price is the one above
  public quiet = { enabled: false, start: '23:00', end: '07:00', max: 50 };
  public eco = { enabled: false, start: '16:00', end: '19:00', idx: -1, freq: 0, volt: 0, active: false };

  private subs: Subscription[] = [];

  constructor(public lab: CfLabService, private system: SystemService, private toastr: NbToastrService, public market: CfMarketService, public prefs: CfPrefsService, public health: CfHealthService, private hist: CfHistoryService) {}
  public fmtDiff = fmtDiff;

  // ---- long-term history, kept in this browser ----
  public histDays = 7;
  public histCols: ({ h: number; j: number } | null)[] = [];
  public histInfo = { n: 0, covered: 0, avgH: 0, avgJ: 0, minH: 0, maxH: 0 };
  private histRaw: CfHistPoint[] = [];
  public async loadHist(days?: number): Promise<void> {
    if (days) { this.histDays = days; }
    const pts = await this.hist.read(this.histDays);
    this.histRaw = pts;
    const COLS = 240;
    const to = Date.now() / 60000, from = to - this.histDays * 1440, span = to - from;
    const sumH: number[] = new Array(COLS).fill(0), sumW: number[] = new Array(COLS).fill(0), cnt: number[] = new Array(COLS).fill(0);
    for (const p of pts) {
      const i = Math.min(COLS - 1, Math.max(0, Math.floor(((p.t - from) / span) * COLS)));
      sumH[i] += p.h; sumW[i] += p.w; cnt[i]++;
    }
    this.histCols = cnt.map((c, i) => c ? { h: sumH[i] / c, j: sumH[i] > 0 ? sumW[i] / sumH[i] : 0 } : null);
    const have = this.histCols.filter((x): x is { h: number; j: number } => !!x);
    const hs = have.map(x => x.h).filter(v => v > 0);
    this.histInfo = {
      n: pts.length,
      covered: Math.round((have.length / COLS) * 100),
      avgH: hs.length ? hs.reduce((a, b) => a + b, 0) / hs.length : 0,
      avgJ: have.length ? have.reduce((a, b) => a + b.j, 0) / have.length : 0,
      minH: hs.length ? Math.min(...hs) : 0,
      maxH: hs.length ? Math.max(...hs) : 0,
    };
  }
  /** SVG path for one series; gaps (no data) break the line so missing time is not drawn as a flat run. */
  public histPath(k: 'h' | 'j'): string {
    const vals = this.histCols.map(c => (c ? c[k] : null));
    const real = vals.filter((v): v is number => v !== null && v > 0);
    if (real.length < 2) { return ''; }
    const lo = Math.min(...real), hi = Math.max(...real), r = hi - lo || 1;
    let d = '', pen = false;
    vals.forEach((v, i) => {
      if (v === null || v <= 0) { pen = false; return; }
      const x = (i / (vals.length - 1)) * 300, y = 56 - ((v - lo) / r) * 52;
      d += (pen ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1) + ' ';
      pen = true;
    });
    return d.trim();
  }
  public exportHist(): void {
    const rows = ['time_utc,ths,watts,asic_c,shares_accepted,shares_rejected'];
    for (const p of this.histRaw) {
      rows.push([new Date(p.t * 60000).toISOString(), p.h.toFixed(3), p.w.toFixed(1), p.c.toFixed(1), p.a, p.r].join(','));
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
    a.download = fileName('history', 'csv');
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  public async clearHist(): Promise<void> {
    if (!window.confirm('Delete the history this browser has kept? This cannot be undone.')) { return; }
    await this.hist.clear();
    await this.loadHist();
  }
  /** live trace for the overlay chart: about the last 30 minutes while this page is open */
  public trace: { hr: number; w: number; t: number }[] = [];
  public tracePoints(k: 'hr' | 'w' | 't'): string {
    const v = this.trace.map(x => x[k]);
    if (v.length < 2) { return ''; }
    const lo = Math.min(...v), hi = Math.max(...v), span = hi - lo || 1;
    return v.map((y, i) => `${(i / (v.length - 1)) * 300},${58 - ((y - lo) / span) * 54}`).join(' ');
  }
  /** one cell per ASIC: hardware-error share and temperature, for spotting an outlier chip */
  public get chipCells(): { n: number; err: number; t: number | null; bad: boolean }[] {
    const d: any = this.dash;
    const chips: { hashRate: number; errorHashRate: number }[] = d?.performance?.chips || [];
    const temps: number[] = d?.thermal?.asicTemps || [];
    const errs = chips.map(c => { const h = Number(c.hashRate) || 0, e = Number(c.errorHashRate) || 0; return h + e > 0 ? e / (h + e) * 100 : 0; });
    return errs.map((e, i) => {
      const others = errs.filter((_, j) => j !== i).sort((a, b) => a - b);
      const med = others.length ? others[Math.floor(others.length / 2)] : 0;
      return { n: i + 1, err: e, t: temps[i] != null ? Number(temps[i]) : null, bad: errs.length >= 3 && e >= 1.5 && e > 3 * med };
    });
  }
  public pingPoints(): string {
    const v = this.health.pingHist;
    if (v.length < 2) { return ''; }
    const hi = Math.max(50, ...v);
    return v.map((y, i) => `${(i / (v.length - 1)) * 300},${58 - (y / hi) * 54}`).join(' ');
  }
  public get pingNow(): number { const v = this.health.pingHist; return v.length ? v[v.length - 1] : 0; }
  public get pingMax(): number { const v = this.health.pingHist; return v.length ? Math.max(...v) : 0; }
  public events: { epoch: number; uptime: number; type: string; text: string }[] = [];
  public eventsFailed = false;
  // ── solo odds and mining control, from the live dashboard ──
  public live: { ghs: number; netDiff: number; shutdown: boolean } | null = null;
  public pauseBusy = false;
  // ── setup checklist ──
  public setup = { pool: false, tz: false, otp: false, backup: false, alerts: false, ready: false };
  public get setupDone(): number { return [this.setup.pool, this.setup.tz, this.setup.otp, this.setup.backup, this.setup.alerts].filter(x => x).length; }
  public loadSetup(): void {
    this.system.getSettingsV2().subscribe({ next: st => { this.setup.otp = !!(st as any).otp; this.setup.tz = this.health.timezoneOk(); this.setup.backup = this.health.backupFresh(); this.setup.ready = true; }, error: () => { /* older firmware */ } });
    this.system.getAlertInfo().subscribe({ next: a => { this.setup.alerts = !!(a as any).hasWebhook; }, error: () => { /* optional */ } });
  }
  public capW = 0;
  public capWinW = 0;
  public capWinStart = '18:00';
  public capWinEnd = '23:00';
  private hhmm(m: number): string { return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; }
  private mins(t: string): number { const [h, m] = (t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); }
  public autoTune = false;
  public guardBusy = false;
  public loadGuards(): void {
    this.system.getSettingsV2().subscribe({ next: st => { this.capW = Number((st as any).powerCapW) || 0; this.autoTune = !!(st as any).autoTune; this.capWinW = Number((st as any).powerCapWinW) || 0; this.capWinStart = this.hhmm(Number((st as any).powerCapWinStart) || 0); this.capWinEnd = this.hhmm(Number((st as any).powerCapWinEnd) || 0); }, error: () => { /* older firmware */ } });
  }
  public async saveGuards(): Promise<void> {
    const cap = Math.round(Number(this.capW) || 0);
    if (cap !== 0 && (cap < 15 || cap > 300)) { this.toastr.warning('Power cap must be 0 (off) or between 15 and 300 W.', 'Check the value'); return; }
    const wc = Math.round(Number(this.capWinW) || 0);
    if (wc !== 0 && (wc < 15 || wc > 300)) { this.toastr.warning('The window power cap must be 0 (off) or between 15 and 300 W.', 'Check the value'); return; }
    this.guardBusy = true;
    try {
      if (!(await this.lab.ensureAuth())) { return; }
      await firstValueFrom(this.system.updateSettingsV2('', { powerCapW: cap, autoTune: this.autoTune, powerCapWinW: wc, powerCapWinStart: this.mins(this.capWinStart), powerCapWinEnd: this.mins(this.capWinEnd) }));
      this.toastr.success(cap ? `Power cap ${cap} W, auto-tune ${this.autoTune ? 'on' : 'off'}.` : `No power cap, auto-tune ${this.autoTune ? 'on' : 'off'}.`, 'Saved');
    } catch { this.toastr.danger('The miner did not accept the settings (needs the matching firmware).', 'Failed'); }
    finally { this.guardBusy = false; }
  }
  public loadLive(): void {
    this.system.getDashboardV2WithSpan().subscribe({
      next: d => {
        const pools: any[] = (d as any)?.stratum?.pools || [];
        const nd = Number((pools.find(p => p?.active) || pools[0])?.networkDifficulty) || pools.map(p => Number(p?.networkDifficulty) || 0).find(x => x > 0) || 0;
        this.setup.pool = pools.some(p => p?.connected);
        this.live = { ghs: Number((d as any)?.performance?.hashRate10m) || 0, netDiff: nd, shutdown: !!(d as any)?.system?.shutdown };
      },
      error: () => { /* keep the last values */ }
    });
  }
  /** Chance of at least one block over the given days: 1 - exp(-hashes / (difficulty * 2^32)). */
  public oddsOver(days: number): number {
    if (!this.live || this.live.netDiff <= 0 || this.live.ghs <= 0) { return 0; }
    return -Math.expm1(-(this.live.ghs * 1e9 * 86400 * days) / (this.live.netDiff * 4294967296));
  }
  public fmtOdds(p: number): string {
    if (p <= 0) { return 'n/a'; }
    const one = 1 / p;
    return p >= 0.01 ? `${(p * 100).toFixed(1)}%` : `1 in ${one >= 1e6 ? (one / 1e6).toFixed(1) + ' million' : Math.round(one).toLocaleString()}`;
  }
  public get expectedYears(): number {
    if (!this.live || this.live.netDiff <= 0 || this.live.ghs <= 0) { return 0; }
    return (this.live.netDiff * 4294967296) / (this.live.ghs * 1e9) / 86400 / 365.25;
  }
  public async pauseResume(): Promise<void> {
    if (!this.live || this.pauseBusy) { return; }
    const pausing = !this.live.shutdown;
    if (!confirm(pausing ? 'Pause mining? The ASICs switch off until you press Resume.' : 'Resume mining? The miner restarts (about a minute).')) { return; }
    this.pauseBusy = true;
    try {
      if (!(await this.lab.ensureAuth())) { return; }
      await firstValueFrom(pausing ? this.system.shutdown('') : this.system.restart(''));
      this.toastr.success(pausing ? 'Mining paused.' : 'Restarting, mining resumes shortly.', pausing ? 'Paused' : 'Resuming');
    } catch { this.toastr.danger('The miner did not accept the request.', 'Failed'); }
    finally { this.pauseBusy = false; setTimeout(() => this.loadLive(), 4000); }
  }

  // ── service: snapshots kept on the miner, before/after comparison, burn-in checklist, prepare for service ──
  public snaps: Snap[] = [];
  public snapsLoaded = false;
  public snapLabel = '';
  public snapBusy = false;
  public cmpIndex = 0;
  public burnHours = 24;
  public readonly coolTarget = 35;
  // ── add an earlier reading by hand (for a miner that was serviced before it had a snapshot) ──
  public manualOpen = false;
  public man = { label: 'Before service', asic: '', vr: '', fan: '', watts: '', ths: '', errs: '', temps: '' };
  public manualError = '';
  private nums(t: string): number[] { return t.split(/[,\s;]+/).filter(x => x !== '').map(Number); }
  public async saveManual(): Promise<void> {
    if (this.snapBusy) { return; }
    const n = Number(this.dash?.performance?.asicCount) || 0;
    const errs = this.nums(this.man.errs), temps = this.nums(this.man.temps);
    const asic = Number(this.man.asic), ths = Number(this.man.ths), watts = Number(this.man.watts);
    if (!n) { this.manualError = 'No live data yet. Try again in a few seconds.'; return; }
    if (errs.length !== n || errs.some(x => !Number.isFinite(x) || x < 0 || x > 100)) { this.manualError = `Enter the error percentage for each of the ${n} chips, separated by commas, for example 3.3, 0.7, 0.6, 0.3.`; return; }
    if (!(asic > 0 && asic < 120)) { this.manualError = 'Enter the hottest ASIC temperature in \u00B0C.'; return; }
    if (!(ths > 0) || !(watts > 0)) { this.manualError = 'Enter the hashrate in TH/s and the power in watts.'; return; }
    if (temps.length && (temps.length !== n || temps.some(x => !Number.isFinite(x) || x <= 0 || x >= 120))) { this.manualError = `Chip temperatures need ${n} values, or leave the box empty.`; return; }
    this.manualError = '';
    const d: any = this.dash;
    const snap: Snap = {
      at: Date.now(), label: (this.man.label.trim() || 'Earlier reading').slice(0, 24), up: 0,
      hr: Math.round(ths * 1000), w: watts, f: Math.round(Number(d?.performance?.frequency) || 0), v: Math.round((Number(d?.power?.coreVoltageActual) || 0) * 1000) / 1000,
      t: asic, vt: Number(this.man.vr) || 0, fr: Math.round(Number(this.man.fan) || 0), fp: 0, rj: 0,
      ch: errs.map((e, i) => ({ h: Math.round(ths * 1000 / n), e, t: temps.length ? temps[i] : asic })),
    };
    this.snapBusy = true;
    try {
      if (await this.storeSnaps([snap, ...this.snaps].slice(0, 3))) { this.cmpIndex = 0; this.manualOpen = false; this.toastr.success('Earlier reading saved as a snapshot.', 'Saved'); }
    } finally { this.snapBusy = false; }
  }
  // ── chip test: does the worst chip's error rate depend on frequency? Measures 10 min, steps ONE frequency step down, settles 5 min, measures 10 min ──
  public chipTest: any = null;
  public chipTestBusy = false;
  private readonly CT_KEY = 'cfChipTest';
  private readonly CT_A = 600; private readonly CT_SETTLE = 300; private readonly CT_B = 600;   // seconds
  private ctLoad(): void { try { const o = JSON.parse(localStorage.getItem(this.CT_KEY) || 'null'); this.chipTest = o && o.phase ? o : null; } catch { this.chipTest = null; } }
  private ctSave(): void { try { if (this.chipTest) { localStorage.setItem(this.CT_KEY, JSON.stringify(this.chipTest)); } else { localStorage.removeItem(this.CT_KEY); } } catch { /* ignore */ } }
  private ctEmpty(n: number) { return { n: 0, h: new Array(n).fill(0), e: new Array(n).fill(0) }; }
  public get ctSecLeft(): number {
    const t = this.chipTest; if (!t) { return 0; }
    const len = t.phase === 'A' ? this.CT_A : t.phase === 'settle' ? this.CT_SETTLE : t.phase === 'B' ? this.CT_B : 0;
    return Math.max(0, Math.round(len - (this.now - t.t0) / 1000));
  }
  /** What the test changes, as text: frequency steps for the normal test, voltage for the voltage test. */
  public isNum(x: any): boolean { return typeof x === 'number'; }
  public ctFrom(t: any): string { return t.kind === 'volt' ? `${t.volt} mV` : `${t.fromMhz} MHz`; }
  public ctTo(t: any): string { return t.kind === 'volt' ? `${t.toV} mV` : `${t.toMhz} MHz`; }
  public get ctText(): string {
    const t = this.chipTest; if (!t) { return ''; }
    const m = Math.ceil(this.ctSecLeft / 60);
    return t.phase === 'A' ? `Measuring at ${this.ctFrom(t)}. About ${m} min left. Keep this page open.`
      : t.phase === 'settle' ? `${t.kind === 'volt' ? 'Raised' : 'Stepped down'} to ${this.ctTo(t)}. Letting it settle, about ${m} min left.`
      : t.phase === 'B' ? `Measuring at ${this.ctTo(t)}. About ${m} min left.` : '';
  }
  public get ctResult(): { lines: { text: string; tone: 'good' | 'bad' | 'same' }[]; summary: string } | null {
    const t = this.chipTest; if (!t || t.phase !== 'done') { return null; }
    const pct = (x: any, i: number) => (x.h[i] + x.e[i]) > 0 ? x.e[i] / (x.h[i] + x.e[i]) * 100 : 0;
    const n = t.a.h.length; const lines: { text: string; tone: 'good' | 'bad' | 'same' }[] = [];
    let worst = 0; for (let i = 1; i < n; i++) { if (pct(t.a, i) > pct(t.a, worst)) { worst = i; } }
    let sumA = 0, sumB = 0, othA = 0, othB = 0;
    for (let i = 0; i < n; i++) {
      const a = pct(t.a, i), b = pct(t.b, i);
      sumA += t.a.h[i]; sumB += t.b.h[i];
      if (i !== worst) { othA += a; othB += b; }
      const tone: 'good' | 'bad' | 'same' = b < a - Math.max(0.3, a * 0.25) ? 'good' : b > a + Math.max(0.3, a * 0.25) ? 'bad' : 'same';
      lines.push({ tone, text: `Chip ${i + 1}: ${a.toFixed(2)}% at ${this.ctFrom(t)} \u2192 ${b.toFixed(2)}% at ${this.ctTo(t)}.` });
    }
    const wa = pct(t.a, worst), wb = pct(t.b, worst);
    const lost = t.a.n && t.b.n && sumA > 0 ? (1 - (sumB / t.b.n) / (sumA / t.a.n)) * 100 : 0;
    lines.push({ tone: 'same', text: t.kind === 'volt' ? `Hashrate change from the step: ${(-lost).toFixed(1)}%.` : `Hashrate cost of the step: about ${Math.max(0, lost).toFixed(1)}%.` });
    let summary: string;
    if (t.kind === 'volt') {
      if (wa < 1) { summary = `No chip had notable errors at ${this.ctFrom(t)} (worst ${wa.toFixed(2)}%), so there is nothing to fix with voltage.`; }
      else if (wb <= wa * 0.6 && (othA - othB) / Math.max(1, n - 1) < wa - wb) {
        summary = `Chip ${worst + 1} responds to voltage: its errors fell from ${wa.toFixed(2)}% to ${wb.toFixed(2)}% at ${this.ctTo(t)} while the others barely moved. It was short of voltage. Staying at the higher voltage costs a little more power; check the power and J/TH tiles before you decide.`;
      } else if (wb >= wa * 0.8) {
        summary = `Chip ${worst + 1} stayed at about ${wb.toFixed(2)}% at ${this.ctTo(t)}, so voltage is not the cause. Go back to ${this.ctFrom(t)}.`;
      } else { summary = `Inconclusive: chip ${worst + 1} improved a little (${wa.toFixed(2)}% to ${wb.toFixed(2)}%). Repeat the test, or run a longer measurement.`; }
      return { lines, summary };
    }
    if (wa < 1) { summary = `No chip had notable errors at ${t.fromMhz} MHz during the test (worst ${wa.toFixed(2)}%), so there is nothing to explain.`; }
    else if (wb <= wa * 0.6 && (othA - othB) / Math.max(1, n - 1) < wa - wb) {
      summary = `Chip ${worst + 1} is frequency-sensitive: its errors fell from ${wa.toFixed(2)}% to ${wb.toFixed(2)}% at ${t.toMhz} MHz while the others barely moved. That chip is marginal at this frequency and voltage. Keep the lower frequency, or try a slightly higher voltage at the old one.`;
    } else if (wb >= wa * 0.8) {
      summary = `Chip ${worst + 1} stayed at about ${wb.toFixed(2)}% after the step, so frequency is not the cause. Heatsink contact, the chip itself or its power connection are more likely. Go back to ${t.fromMhz} MHz.`;
    } else { summary = `Inconclusive: chip ${worst + 1} improved a little (${wa.toFixed(2)}% to ${wb.toFixed(2)}%). Repeat the test, or run a longer measurement.`; }
    return { lines, summary };
  }
  public async startChipTest(): Promise<void> {
    const d: any = this.dash;
    if (this.chipTestBusy || this.chipTest || this.lab.running || this.soak.active) { return; }
    const f = Number(d?.performance?.frequency) || 0, n = Number(d?.performance?.asicCount) || 0;
    if (!f || !n || this.live?.shutdown) { this.toastr.warning('The miner must be mining.', 'Not started'); return; }
    if ((Number(d?.system?.uptime) || 0) < 1200) { this.toastr.warning('Let the miner run for at least 20 minutes after a restart first.', 'Not started'); return; }
    this.chipTestBusy = true;
    try {
      const st: any = await firstValueFrom(this.system.getSettingsV2());
      const opts: number[] = (st.frequencyOptions || []).map(Number).filter((x: number) => x < f).sort((a: number, b: number) => b - a);
      if (!opts.length) { this.toastr.warning('There is no lower frequency to step down to.', 'Not started'); return; }
      if (!confirm(`Chip test: the page will measure for 10 minutes, then lower the frequency from ${f} to ${opts[0]} MHz (voltage unchanged), settle 5 minutes and measure 10 minutes more. You can go back to ${f} MHz afterwards. Keep this page open. Start?`)) { return; }
      this.chipTest = { phase: 'A', fromMhz: f, toMhz: opts[0], volt: Number(st.coreVoltage) || 0, t0: Date.now(), a: this.ctEmpty(n), b: this.ctEmpty(n) };
      this.ctSave();
    } catch { this.toastr.danger('Could not read the settings.', 'Not started'); }
    finally { this.chipTestBusy = false; }
  }
  /** Voltage test: raises the voltage by one offered step (at most +20 mV, never above 1200 mV) and compares every chip. */
  public async startVoltTest(): Promise<void> {
    const d: any = this.dash;
    if (this.chipTestBusy || this.chipTest || this.lab.running || this.soak.active) { return; }
    const f = Number(d?.performance?.frequency) || 0, n = Number(d?.performance?.asicCount) || 0;
    if (!f || !n || this.live?.shutdown) { this.toastr.warning('The miner must be mining.', 'Not started'); return; }
    if ((Number(d?.system?.uptime) || 0) < 1200) { this.toastr.warning('Let the miner run for at least 20 minutes after a restart first.', 'Not started'); return; }
    if ((Number(d?.thermal?.asicTemp) || 0) > 60 || (Number(d?.thermal?.vrTemp) || 0) > 70) { this.toastr.warning('The miner is too hot to raise the voltage. Let it cool first.', 'Not started'); return; }
    this.chipTestBusy = true;
    try {
      const st: any = await firstValueFrom(this.system.getSettingsV2());
      const v = Number(st.coreVoltage) || 0;
      const cap = Math.min(v + 20, 1200, Number(st.absMaxCoreVoltage) || 1200);
      const opts: number[] = (st.voltageOptions || []).map(Number).filter((x: number) => x > v && x <= cap).sort((a: number, b: number) => a - b);
      if (!v || !opts.length) { this.toastr.warning('There is no higher voltage within +20 mV to try.', 'Not started'); return; }
      if (!confirm(`Voltage test: the page will measure for 10 minutes at ${v} mV, raise the core voltage to ${opts[0]} mV (frequency unchanged, at most +20 mV), settle 5 minutes and measure 10 minutes more. The miner will use a little more power and run slightly warmer. It stops by itself if the ASIC passes 70 \u00b0C. You can go back to ${v} mV afterwards. Keep this page open. Start?`)) { return; }
      this.chipTest = { kind: 'volt', phase: 'A', fromMhz: f, toMhz: f, volt: v, toV: opts[0], t0: Date.now(), a: this.ctEmpty(n), b: this.ctEmpty(n) };
      this.ctSave();
    } catch { this.toastr.danger('Could not read the settings.', 'Not started'); }
    finally { this.chipTestBusy = false; }
  }
  public lastChipTest: { at: number; from: string | number; to: string | number; lines: { text: string; tone: string }[]; summary: string } | null = null;
  private ctLoadLast(): void { try { this.lastChipTest = JSON.parse(localStorage.getItem('cfChipTestLast') || 'null'); } catch { this.lastChipTest = null; } }
  public async cancelChipTest(restore: boolean): Promise<void> {
    const t = this.chipTest; if (!t || this.chipTestBusy) { return; }
    const res = this.ctResult;
    if (res) { this.lastChipTest = { at: Date.now(), from: this.ctFrom(t), to: this.ctTo(t), lines: res.lines, summary: res.summary }; try { localStorage.setItem('cfChipTestLast', JSON.stringify(this.lastChipTest)); } catch { /* ignore */ } }
    this.chipTestBusy = true;
    try {
      if (restore && t.phase !== 'A') {
        if (!(await this.lab.ensureAuth())) { return; }
        await this.lab.applySetting(t.fromMhz, t.volt);
        this.toastr.success(`Back to ${this.ctFrom(t)}.`, 'Restored');
      }
      this.chipTest = null; this.ctSave();
    } catch { this.toastr.danger(`Could not change the setting back. Set ${this.ctFrom(t)} in Settings.`, 'Failed'); }
    finally { this.chipTestBusy = false; setTimeout(() => this.loadSettings(), 3000); }
  }
  /** called every 5 s with the live data; keeps the test moving */
  private async ctTick(): Promise<void> {
    const t = this.chipTest, d: any = this.dash;
    if (!t || t.phase === 'done' || !d?.performance?.chips) { return; }
    const chips: { hashRate: number; errorHashRate: number }[] = d.performance.chips;
    if (this.live?.shutdown || (Number(d.thermal?.asicTemp) || 0) > 70) { this.chipTest = null; this.ctSave(); this.toastr.warning('Chip test stopped because the miner is stopped or hot.', 'Stopped'); return; }
    const el = (Date.now() - t.t0) / 1000;
    if (t.phase === 'A' || t.phase === 'B') {
      const acc = t.phase === 'A' ? t.a : t.b;
      if (chips.length === acc.h.length && (Number(d.performance.frequency) || 0) === (t.phase === 'A' ? t.fromMhz : t.toMhz)) {
        chips.forEach((c, i) => { acc.h[i] += Number(c.hashRate) || 0; acc.e[i] += Number(c.errorHashRate) || 0; });
        acc.n++;
      }
    }
    if (t.phase === 'A' && el >= this.CT_A && !this.chipTestBusy) {
      this.chipTestBusy = true;
      try {
        if (!(await this.lab.ensureAuth())) { this.chipTest = null; this.ctSave(); return; }
        await this.lab.applySetting(t.toMhz, t.kind === 'volt' ? t.toV : t.volt);
        t.phase = 'settle'; t.t0 = Date.now();
      } catch { this.toastr.danger('Could not lower the frequency. The test was cancelled.', 'Failed'); this.chipTest = null; }
      finally { this.chipTestBusy = false; this.ctSave(); }
    } else if (t.phase === 'settle' && el >= this.CT_SETTLE) { t.phase = 'B'; t.t0 = Date.now(); this.ctSave(); }
    else if (t.phase === 'B' && el >= this.CT_B) { t.phase = 'done'; this.ctSave(); const r = this.ctResult; if (r) { void this.lab.tellDiscord(`${t.kind === 'volt' ? 'Voltage test' : 'Chip test'} finished (${this.ctFrom(t)} vs ${this.ctTo(t)}). ${r.summary}`); } }
    else if (t.phase === 'A' || t.phase === 'B') { if (Math.round(el) % 60 < 5) { this.ctSave(); } }
  }
  /** One printable page: snapshots, before/after comparison, verdict, chip test and burn-in. Opens in any browser, print to PDF from there. */
  public downloadServiceReport(): void {
    const esc = (x: any) => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[c]);
    const now = this.snapNow;
    const rows = (r: string[][], head: string[]) => `<table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${r.map(x => `<tr>${x.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    let h = `<h1>Miner service report</h1><p>${esc(location.hostname)} &middot; ${esc(new Date().toLocaleString('en-GB'))} ${(this.dash as any)?.system?.version ? ' &middot; firmware ' + esc((this.dash as any).system.version) : ''}</p>`;
    if (now) { h += `<h2>Now</h2><p>${now.hr / 1000 > 0 ? (now.hr / 1000).toFixed(2) : '0'} TH/s, ${now.w} W, ${jth(now).toFixed(1)} J/TH, ASIC ${now.t} &deg;C, regulator ${now.vt} &deg;C, fan ${now.fr} rpm, ${now.f} MHz.</p>`; }
    if (this.snaps.length) { h += '<h2>Snapshots on the miner</h2>' + rows(this.snaps.map(x => [x.label, this.snapDate(x), (x.hr / 1000).toFixed(2) + ' TH/s', x.w + ' W', jth(x).toFixed(1) + ' J/TH', x.t + ' \u00B0C', x.ch.map(c => c.e.toFixed(1) + '%').join(' / ')]), ['Name', 'Date', 'Hashrate', 'Power', 'Efficiency', 'ASIC', 'Chip errors']); }
    const c = this.snapCmp;
    if (c && this.snaps[this.cmpIndex]) {
      h += `<h2>${esc(this.snaps[this.cmpIndex].label)} compared with now</h2>`;
      if (!c.sameSettings) { h += '<p><b>The frequency or voltage differs from the snapshot, so temperatures and power are not a fair comparison.</b></p>'; }
      h += rows(c.rows.map(r => [r.name, r.before, r.now, r.delta]), ['Reading', 'Before', 'Now', 'Change']);
    }
    const v = this.verdict;
    if (this.snaps.length) { h += '<h2>After-service verdict</h2>' + (v.ready ? `<ul>${v.lines.map(l => `<li>${esc(l.text)}</li>`).join('')}</ul><p><b>${esc(v.summary)}</b></p>` : `<p>${esc(v.wait)}</p>`); }
    const ct = this.ctResult || (this.lastChipTest ? { lines: this.lastChipTest.lines, summary: this.lastChipTest.summary } : null);
    if (ct) { h += `<h2>Chip test</h2><ul>${ct.lines.map(l => `<li>${esc(l.text)}</li>`).join('')}</ul><p><b>${esc(ct.summary)}</b></p>`; }
    const b = this.burn;
    if (b.length) { h += `<h2>Burn-in check (${this.burnHours} h)</h2>` + rows(b.map(x => [x.ok ? 'Pass' : 'Not yet', x.name, x.text]), ['Result', 'Check', 'Detail']) + `<p><b>${this.burnPass ? 'Burn-in passed.' : 'Not passed yet.'}</b></p>`; }
    const doc = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Miner service report</title><style>body{font:14px/1.5 system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#111}h1{font-size:1.5rem}h2{font-size:1.05rem;margin-top:1.6rem;border-bottom:1px solid #ccc;padding-bottom:.2rem}table{border-collapse:collapse;width:100%;font-size:.85rem}th,td{border:1px solid #ccc;padding:.3rem .5rem;text-align:left}th{background:#f2f2f2}@media print{body{margin:0}}</style></head><body>${h}</body></html>`;
    try {
      const url = URL.createObjectURL(new Blob([doc], { type: 'text/html' }));
      const a = document.createElement('a');
      a.href = url; a.download = fileName('service-report', 'html'); a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch { this.toastr.danger('The browser blocked the download.', 'Failed'); }
  }
  public snapJth(x: Snap): number { return jth(x); }
  public async loadSnaps(): Promise<void> {
    try { const r: any = await firstValueFrom(this.system.getSnapshots('')); this.snaps = Array.isArray(r) ? r : []; this.snapsLoaded = true; }
    catch { this.snapsLoaded = false; }
  }
  private async storeSnaps(list: Snap[]): Promise<boolean> {
    try {
      if (!(await this.lab.ensureAuth())) { return false; }
      await firstValueFrom(this.system.putSnapshots(list, ''));
      this.snaps = list;
      return true;
    } catch { this.toastr.danger('The miner did not accept the snapshot. This needs the newer firmware.', 'Failed'); return false; }
  }
  /** newest first, at most three: the oldest is dropped when a fourth is saved */
  private async addSnap(label: string): Promise<boolean> {
    const s = snapFromDash(this.dash, label);
    if (!s) { this.toastr.warning('No live data yet. Try again in a few seconds.', 'Not saved'); return false; }
    return this.storeSnaps([s, ...this.snaps].slice(0, 3));
  }
  public async saveSnap(): Promise<void> {
    if (this.snapBusy) { return; }
    this.snapBusy = true;
    try {
      if (await this.addSnap(this.snapLabel.trim() || 'Snapshot')) { this.snapLabel = ''; this.cmpIndex = 0; this.toastr.success('Snapshot saved on the miner.', 'Saved'); }
    } finally { this.snapBusy = false; }
  }
  public async deleteSnap(i: number): Promise<void> {
    if (this.snapBusy || !confirm('Delete the snapshot "' + this.snaps[i].label + '"?')) { return; }
    this.snapBusy = true;
    try { await this.storeSnaps(this.snaps.filter((_, j) => j !== i)); if (this.cmpIndex >= this.snaps.length) { this.cmpIndex = 0; } } finally { this.snapBusy = false; }
  }
  public snapDate(s: Snap): string { return new Date(s.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }
  public get snapNow(): Snap | null { return snapFromDash(this.dash, 'Now'); }
  public get snapCmp(): { rows: CompareRow[]; sameSettings: boolean } | null {
    const a = this.snaps[this.cmpIndex], b = this.snapNow;
    return a && b ? compareSnaps(a, b) : null;
  }
  public get verdict(): ServiceVerdict { return serviceVerdict(this.dash, this.snaps[this.cmpIndex] || null); }
  public get burn(): BurnCheck[] { return burnIn(this.dash, this.snaps[this.cmpIndex] || null, this.burnHours); }
  public get burnPass(): boolean { const b = this.burn; return b.length > 0 && b.every(x => x.ok); }
  public get coolingDown(): boolean { return !!this.live?.shutdown; }
  public get coolNow(): number { return Number((this.dash as any)?.thermal?.asicTemp) || 0; }
  public get safeToOpen(): boolean { return this.coolingDown && this.coolNow > 0 && this.coolNow <= this.coolTarget; }
  public async prepareService(): Promise<void> {
    if (this.snapBusy || !this.live || this.live.shutdown) { return; }
    if (!confirm('Prepare for service? This saves a snapshot, then switches the ASICs off. The fan keeps cooling the board. Restart the miner afterwards to mine again.')) { return; }
    this.snapBusy = true;
    try {
      if (!(await this.lab.ensureAuth())) { return; }
      if (!(await this.addSnap('Before service'))) { return; }
      await firstValueFrom(this.system.shutdown(''));
      this.toastr.success('Snapshot saved and mining stopped. Wait until the board is cool, then unplug it before opening.', 'Ready for service');
    } catch { this.toastr.danger('The miner did not accept the request.', 'Failed'); }
    finally { this.snapBusy = false; setTimeout(() => this.loadLive(), 4000); }
  }
  // ── long-term daily log kept on the miner (up to 90 days) ──
  public daily: { d: number; hr: number; jth: number; w: number; t: number; wh: number; sh: number; n: number; ce?: number; wr?: number; rc?: number; cc?: number[]; today?: boolean }[] = [];
  /** Change journal kept on the miner. */
  public journal: { ts: number; of: number; ov: number; nf: number; nv: number; src: number; before: { j: number; h: number; c: number } | null; after: { j: number; h: number; c: number } | null }[] = [];
  public journalFailed = false;
  public jrWhen(ts: number): string { return ts > 0 ? new Date(ts * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'time unknown'; }
  public jrNum(n: { j: number; h: number; c: number } | null): string {
    if (!n) { return 'not yet'; }
    const p: string[] = [];
    if (n.j > 0) { p.push(n.j.toFixed(2) + ' J/TH'); }
    if (n.h > 0) { p.push((n.h / 1000).toFixed(2) + ' TH/s'); }
    if (n.c >= 0) { p.push('worst chip ' + n.c.toFixed(1) + '%'); }
    return p.length ? p.join(', ') : 'no data';
  }
  public jrVerdict(e: { before: { j: number; h: number; c: number } | null; after: { j: number; h: number; c: number } | null }): string {
    if (!e.before || !e.after || e.before.j <= 0 || e.after.j <= 0) { return ''; }
    const d = (e.after.j / e.before.j - 1) * 100;
    return `${d > 0 ? '+' : ''}${d.toFixed(1)}% J/TH`;
  }
  /** Per-chip error history: one line per chip, all on one scale. */
  public get chipLines(): { chip: number; points: string; last: number }[] {
    const days = this.daily;
    const nch = Math.max(0, ...days.map(x => (x.cc ? x.cc.length : 0)));
    if (days.length < 2 || nch < 1) { return []; }
    let hi = 0;
    for (const x of days) { for (const v of x.cc || []) { if (v > hi) { hi = v; } } }
    if (hi < 1) { hi = 1; }
    const out: { chip: number; points: string; last: number }[] = [];
    for (let c = 0; c < nch; c++) {
      const pts: string[] = [];
      let last = -1;
      days.forEach((x, i) => {
        const v = x.cc && x.cc[c] !== undefined ? x.cc[c] : -1;
        if (v >= 0) { pts.push(`${(i / (days.length - 1)) * 300},${58 - (v / hi) * 54}`); last = v; }
      });
      if (pts.length >= 2) { out.push({ chip: c + 1, points: pts.join(' '), last }); }
    }
    return out;
  }
  public get chipScale(): number {
    let hi = 0;
    for (const x of this.daily) { for (const v of x.cc || []) { if (v > hi) { hi = v; } } }
    return Math.max(1, hi);
  }
  public get wifiDays(): number { return this.daily.filter(x => (x.wr ?? 0) < 0).length; }
  /** Weakest Wi-Fi signal of each day (closer to 0 is better), as chart points. */
  public wifiSpark(): string {
    const v = this.daily.map(x => (x.wr ?? 0) < 0 ? (x.wr as number) : NaN);
    const ok = v.filter(y => !isNaN(y));
    if (ok.length < 2) { return ''; }
    const lo = Math.min(...ok), hi = Math.max(...ok), span = hi - lo || 1;
    const pts: string[] = [];
    v.forEach((y, i) => { if (!isNaN(y)) { pts.push(`${(i / (v.length - 1)) * 300},${58 - ((y - lo) / span) * 54}`); } });
    return pts.join(' ');
  }
  public get wifiWorst(): number { return Math.min(0, ...this.daily.filter(x => (x.wr ?? 0) < 0).map(x => x.wr as number)); }
  public get wifiDrops(): number { return this.daily.reduce((s, x) => s + (x.rc ?? 0), 0); }
  /** The charts under Long-term history. The worst-chip chart only appears once the miner has recorded chip errors (newer firmware). */
  public get sparks(): { k: string; n: string }[] {
    const s = [{ k: 'jth', n: 'Efficiency (J/TH, lower is better)' }, { k: 'hr', n: 'Hashrate (GH/s)' }, { k: 't', n: 'Hottest ASIC (\u00B0C)' }];
    if (this.daily.filter(x => (x.ce ?? -1) >= 0).length >= 2) { s.push({ k: 'ce', n: 'Worst chip hardware errors (%)' }); }
    return s;
  }
  public dailyFailed = false;
  // ── maintenance guide and schedule (dates kept in this browser) ──
  public maintTasks: MaintTask[] = MAINT_TASKS;
  public maint = startMaint();
  public maintLeft(t: MaintTask): number { return daysLeft(t, this.maint); }
  public maintEvery(t: MaintTask): number { return intervalDays(t, this.maint); }
  public maintText(t: MaintTask): string {
    const d = this.maintLeft(t);
    return d < 0 ? `overdue by ${-d} day${d === -1 ? '' : 's'}` : d === 0 ? 'due today' : `due in ${d} day${d === 1 ? '' : 's'}`;
  }
  public maintLast(t: MaintTask): string { const v = this.maint.done[t.id]; return v ? new Date(v).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'not yet (counting from ' + new Date(this.maint.start).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ')'; }
  public maintDone(t: MaintTask): void { this.maint = { ...this.maint, done: { ...this.maint.done, [t.id]: Date.now() } }; saveMaint(this.maint); }
  public maintSetDays(t: MaintTask, ev: Event): void {
    const n = Math.round(Number((ev.target as HTMLInputElement).value));
    if (!(n >= 1 && n <= 1000)) { return; }
    this.maint = { ...this.maint, days: { ...this.maint.days, [t.id]: n } }; saveMaint(this.maint);
  }
  /** Dashed lines on the history charts where settings were changed from this browser. */
  public marks: { x: number; label: string }[] = [];
  private computeMarks(): { x: number; label: string }[] {
    const days = this.daily;
    if (days.length < 2) { return []; }
    const keyOf = (t: number) => { const d = new Date(t); const doy = Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(d.getFullYear(), 0, 1)) / 86400000); return (d.getFullYear() - 1900) * 1000 + doy; };
    const out: { x: number; label: string }[] = [];
    for (const c of readChanges()) {
      const k = keyOf(c.t);
      const i = days.findIndex(x => x.d >= k);
      if (i < 0 || days[i].d > k || days[i].d < days[0].d) { continue; }   // only days that exist in the log
      out.push({ x: (i / (days.length - 1)) * 300, label: `${c.what}: ${c.from} → ${c.to}` });
    }
    return out;
  }
  public loadDaily(): void {
    this.system.getDaily().subscribe({
      next: d => { this.daily = d.filter(x => x && x.n >= 5); this.dailyFailed = false; this.marks = this.computeMarks(); },
      error: () => { this.dailyFailed = true; }
    });
    this.system.getJournal().subscribe({
      next: j => { this.journal = Array.isArray(j) ? j : []; this.journalFailed = false; },
      error: () => { this.journalFailed = true; }
    });
  }
  public dayDate(key: number): string {
    const y = 1900 + Math.floor(key / 1000), doy = key % 1000;
    return new Date(y, 0, 1 + doy).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }
  /** SVG polyline points for one metric, scaled into a 300 x 60 box. */
  public spark(metric: 'hr' | 'jth' | 'wh' | 't' | 'ce'): string {
    const v = this.daily.map(x => Math.max(0, Number(x[metric]) || 0));
    if (v.length < 2) { return ''; }
    const lo = Math.min(...v), hi = Math.max(...v), span = hi - lo || 1;
    return v.map((y, i) => `${(i / (v.length - 1)) * 300},${58 - ((y - lo) / span) * 54}`).join(' ');
  }
  /** Compare the latest 7 full days with the first 7 days on record. Needs at least 14 days. */
  public get dailyTrend(): { jthPct: number; hrPct: number } | null {
    const full = this.daily.filter(x => !x.today);
    if (full.length < 14) { return null; }
    const avg = (a: typeof full, k: 'jth' | 'hr') => a.reduce((s, x) => s + x[k], 0) / a.length;
    const first = full.slice(0, 7), last = full.slice(-7);
    const j0 = avg(first, 'jth'), h0 = avg(first, 'hr');
    return { jthPct: j0 > 0 ? (avg(last, 'jth') / j0 - 1) * 100 : 0, hrPct: h0 > 0 ? (avg(last, 'hr') / h0 - 1) * 100 : 0 };
  }
  /** Download the daily log as a spreadsheet file. Cost uses the normal price per kWh set on this page (flat rate). */
  public downloadDailyCsv(): void {
    const rows = ['date,avg_hashrate_GHs,efficiency_J_per_TH,avg_power_W,hottest_asic_C,energy_Wh,shares,minutes_sampled,cost_at_normal_price,worst_chip_error_pct,weakest_wifi_dBm,wifi_drops'];
    const nChips = Math.max(0, ...this.daily.map(x => (x.cc ? x.cc.length : 0)));
    for (let c = 1; c <= nChips; c++) { rows[0] += `,chip${c}_error_pct`; }
    for (const x of this.daily) {
      const y = 1900 + Math.floor(x.d / 1000), doy = x.d % 1000;
      const dt = new Date(y, 0, 1 + doy);
      const iso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      rows.push([iso, x.hr, x.jth, x.w, x.t, x.wh, x.sh, x.n, (x.wh / 1000 * this.price).toFixed(3), (x.ce ?? -1) >= 0 ? x.ce : '', (x.wr ?? 0) < 0 ? x.wr : '', x.rc ?? '', ...Array.from({ length: nChips }, (_, c) => x.cc && (x.cc[c] ?? -1) >= 0 ? x.cc[c] : '')].join(','));
    }
    try {
      const url = URL.createObjectURL(new Blob([rows.join('\n') + '\n'], { type: 'text/csv' }));
      const a = document.createElement('a');
      a.href = url; a.download = fileName('daily-log', 'csv'); a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch { this.toastr.danger('The browser blocked the download.', 'Failed'); }
  }
  /** Open a one-page report (from the 90-day log) in a new tab, ready to print or save as PDF. */
  public printReport(): void {
    const d = this.daily;
    if (!d.length) { return; }
    const esc = (t: unknown) => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
    const date = (k: number) => new Date(1900 + Math.floor(k / 1000), 0, 1 + (k % 1000));
    const fmt = (k: number) => date(k).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const n = d.length;
    const avg = (k: 'hr' | 'jth' | 'w') => d.reduce((a, x) => a + (Number(x[k]) || 0), 0) / n;
    const kwh = this.dailyKwh;
    const hot = Math.max(...d.map(x => Number(x.t) || 0));
    const shares = d.reduce((a, x) => a + (Number(x.sh) || 0), 0);
    const tr = this.dailyTrend;
    const rows = d.slice(-14).reverse().map(x => `<tr><td>${esc(fmt(x.d))}</td><td>${(x.hr / 1000).toFixed(2)}</td><td>${x.jth.toFixed(2)}</td><td>${Math.round(x.w)}</td><td>${Math.round(x.t)}</td><td>${(x.wh / 1000).toFixed(2)}</td><td>${(x.wh / 1000 * this.price).toFixed(2)}</td></tr>`).join('');
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Miner report</title><style>
body{font:14px/1.45 system-ui,Segoe UI,Arial,sans-serif;color:#111;margin:28px auto;max-width:760px;padding:0 16px}
h1{font-size:22px;margin:0 0 2px}p.s{color:#555;margin:0 0 18px}
.g{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:18px}
.k{border:1px solid #bbb;padding:10px 12px}.k b{display:block;font-size:20px}.k span{color:#555;font-size:12px}
table{width:100%;border-collapse:collapse}th,td{padding:5px 8px;border-bottom:1px solid #ddd;text-align:right}th:first-child,td:first-child{text-align:left}
th{background:#f3f3f3;font-size:12px}p.n{color:#666;font-size:12px;margin-top:14px}
@media print{body{margin:0}button{display:none}}</style></head><body>
<button onclick="window.print()">Print / save as PDF</button>
<h1>Miner report</h1>
<p class="s">${esc(location.hostname)} · ${esc(fmt(d[0].d))} to ${esc(fmt(d[n - 1].d))} (${n} days of data)</p>
<div class="g">
<div class="k"><b>${(avg('hr') / 1000).toFixed(2)} TH/s</b><span>average hashrate</span></div>
<div class="k"><b>${avg('jth').toFixed(2)} J/TH</b><span>average efficiency</span></div>
<div class="k"><b>${Math.round(avg('w'))} W</b><span>average power</span></div>
<div class="k"><b>${kwh.toFixed(1)} kWh</b><span>energy used</span></div>
<div class="k"><b>£${(kwh * this.price).toFixed(2)}</b><span>cost at ${(this.price * 100).toFixed(1)}p per kWh (flat rate)</span></div>
<div class="k"><b>${Math.round(hot)} °C</b><span>hottest ASIC reading</span></div>
<div class="k"><b>${shares.toLocaleString('en-GB')}</b><span>shares sent</span></div>
${tr ? `<div class="k"><b>${tr.hrPct >= 0 ? '+' : ''}${tr.hrPct.toFixed(1)}%</b><span>hashrate, last 7 days vs first 7</span></div><div class="k"><b>${tr.jthPct >= 0 ? '+' : ''}${tr.jthPct.toFixed(1)}%</b><span>J/TH, last 7 days vs first 7 (lower is better)</span></div>` : ''}
</div>
<table><thead><tr><th>Day</th><th>TH/s</th><th>J/TH</th><th>Watts</th><th>Max °C</th><th>kWh</th><th>Cost £</th></tr></thead><tbody>${rows}</tbody></table>
<p class="n">Last 14 days shown. Data comes from the log kept on the miner. Cost uses one flat price and ignores standing charges.</p>
</body></html>`;
    const w = window.open('', '_blank');
    if (!w) { this.toastr.danger('The browser blocked the new tab. Allow pop-ups for this page.', 'Failed'); return; }
    w.document.open(); w.document.write(html); w.document.close();
  }
  public get dailyKwh(): number { return this.daily.reduce((s, x) => s + x.wh, 0) / 1000; }
  public loadEvents(): void {
    this.system.getEvents().subscribe({
      next: e => { this.events = [...e].reverse(); this.eventsFailed = false; },
      error: () => { this.eventsFailed = true; }
    });
  }
  public eventWhen(e: { epoch: number; uptime: number }): string {
    if (e.epoch > 0) { return new Date(e.epoch * 1000).toLocaleString(); }
    return 'up ' + Math.floor(e.uptime / 60) + ' min into that run';
  }
  public eventIcon(t: string): string { return t === 'boot' ? '\u21BB' : t === 'best' ? '\u2605' : t === 'network' ? '\u21C4' : t === 'setting' ? '\u2699' : t === 'pool' ? '\u26A1' : '\u26A0'; }

  ngOnInit(): void {
    this.loadEvents();
    this.loadDaily();
    this.loadSnaps();
    this.ctLoad();
    this.ctLoadLast();
    this.loadLive();
    this.loadGuards();
    this.loadSetup();
    this.subs.push(this.lab.state$.subscribe(s => this.state = s));
    this.subs.push(this.lab.results$.subscribe(r => this.results = r));
    this.subs.push(this.lab.pending$.subscribe(p => this.pending = p));
    try {
      const p = Number(localStorage.getItem('cfPrice')); if (p > 0) { this.price = p; }
      this.currency = localStorage.getItem('cfCur') || '£';
      try { const t = JSON.parse(localStorage.getItem('cfTariff') || 'null'); if (t && t.offPrice >= 0 && t.start && t.end) { this.tariff = { on: !!t.on, offPrice: Number(t.offPrice) || 0, start: String(t.start), end: String(t.end) }; } } catch { /* ignore */ }
      const pe = Number(localStorage.getItem('cfPoolEst')); if (pe > 0 && pe < 1) { this.poolEst = pe; }
      const hp = Number(localStorage.getItem('cfHeatPrice')); if (hp > 0) { this.heatPrice = hp; }
      const pr = Number(localStorage.getItem('cfPsuRated')); if (pr > 0) { this.psuRated = pr; }
      const pw = Number(localStorage.getItem('cfPsuWall')); if (pw > 0) { this.psuWall = pw; }
      const e = Number(localStorage.getItem('cfPsuEff')); if (e >= 50 && e <= 100) { this.psuEff = e; }
    } catch { /* ignore */ }
    try { const p = JSON.parse(localStorage.getItem('cfProfiles') || '[]'); if (Array.isArray(p)) { this.profiles = p.filter((x: any) => x && x.name && x.freq > 0 && x.volt > 0).slice(0, 12); } } catch { /* ignore */ }
    Object.assign(this.cfg, CfLabService.loadConfig());
    this.loadSettings();
    this.loadHist();
    // live readout: poll only while a sweep is not already doing it
    this.subs.push(timer(0, 5000).pipe(filter(() => !pollingPaused())).subscribe(() => {
      this.now = Date.now();
      if (!this.lab.running) { this.poll(); }
    }));
  }

  private gone = false;
  ngOnDestroy(): void { this.gone = true; this.subs.forEach(s => s.unsubscribe()); }

  private async poll(): Promise<void> {
    try {
      this.dash = await firstValueFrom(this.system.getDashboardV2WithSpan());
      this.offline = false;
      this.ctTick();
      const dd: any = this.dash;
      const hr = Number(dd?.performance?.hashRate) || 0, pw = Number(dd?.power?.watts) || 0, tp = Number(dd?.thermal?.asicTemp) || 0;
      if (hr > 0 || pw > 0) {
        this.trace.push({ hr, w: pw, t: tp });
        if (this.trace.length > 360) { this.trace.shift(); }
      }
    } catch { this.offline = true; }
  }

  public async loadSettings(): Promise<void> {
    try {
      const s: any = await firstValueFrom(this.system.getSettingsV2());
      this.start = {
        frequency: s.frequency, coreVoltage: s.coreVoltage,
        absMinCoreVoltage: s.absMinCoreVoltage || 1005, overheatTemp: 0, vrOverheatTemp: 0,
      };
      this.defaults = { freq: s.defaultFrequency, volt: s.defaultCoreVoltage };
      this.otpOn = !!s.otp;
      this.eco = {
        enabled: !!s.ecoWinEnabled, start: this.m2t(s.ecoWinStart ?? 960), end: this.m2t(s.ecoWinEnd ?? 1140),
        idx: this.profiles.findIndex(p => p.freq === s.ecoWinFreq && p.volt === s.ecoWinVolt),
        freq: s.ecoWinFreq || 0, volt: s.ecoWinVolt || 0, active: !!s.ecoWinActive,
      };
      this.quiet = { enabled: !!s.quietEnabled, start: this.m2t(s.quietStart ?? 1380), end: this.m2t(s.quietEnd ?? 420), max: s.quietMax || 50 };
      this.schedOn = !!s.schedEnabled;
      this.fanAuto = !Array.isArray(s.fans) || s.fans.every((f: any) => f.mode !== 0);
      if (!this.cfg.floorMv || this.cfg.floorMv > s.coreVoltage) { this.cfg.floorMv = Math.max(s.absMinCoreVoltage || 1005, s.coreVoltage - 60); }
      if (!this.cfg.floorMhz || this.cfg.floorMhz > s.frequency) { this.cfg.floorMhz = Math.max(300, s.frequency - 75); }
    } catch { /* offline banner shows it */ }
  }

  // ── derived numbers ──
  public setPsu(key: 'psuRated' | 'psuWall', v: any): void {
    const n = Number(v); this[key] = n > 0 ? n : 0;
    try { localStorage.setItem(key === 'psuRated' ? 'cfPsuRated' : 'cfPsuWall', String(this[key])); } catch { /* ignore */ }
  }
  /** Board DC power as % of the PSU's label rating. */
  public get psuLoadPct(): number { return this.psuRated > 0 ? this.watts / this.psuRated * 100 : 0; }
  public get psuLoadNote(): string {
    const l = this.psuLoadPct;
    if (!l) { return ''; }
    if (l > 85) { return 'Very high load. Hot PSU, shorter life and more ripple. A bigger supply is safer.'; }
    if (l > 75) { return 'High. Works, but check the PSU stays cool.'; }
    if (l >= 30) { return 'Good range. Most supplies are most efficient around here.'; }
    return 'Light load. Fine, but efficiency drops a little on a much larger supply.';
  }
  /** Measured efficiency = board DC power / wall-meter power. */
  public get psuMeasuredEff(): number { const e = this.psuWall > 0 ? this.watts / this.psuWall * 100 : 0; return e >= 50 && e <= 100 ? e : 0; }
  public useMeasuredEff(): void { const e = Math.round(this.psuMeasuredEff * 10) / 10; if (e) { this.psuEff = e; try { localStorage.setItem('cfPsuEff', String(e)); } catch { /* ignore */ } } }
  /** Money saved per month by a PSU of the given efficiency, compared with the one in use. */
  public psuSaveMonth(target: number): number {
    const now = this.watts / (this.psuEff / 100), then = this.watts / (target / 100);
    return Math.max(0, (now - then) / 1000 * 24 * 30 * this.price);
  }
  public get psuTargets(): number[] { return [92, 94, 96].filter(t => t > this.psuEff + 0.5); }
  public get wallFactor(): number { return Math.max(0.5, this.psuEff / 100); }
  private get wall(): number { return Math.max(0.5, this.psuEff / 100); }
  public get watts(): number { return Number(this.dash?.power.watts) || 0; }
  public get ths(): number { return (Number(this.dash?.performance.hashRate1m) || 0) / 1000; }
  public get jth(): number { return this.ths > 0 ? this.watts / this.ths : 0; }
  public get asic(): number { return Number(this.dash?.thermal.asicTemp) || 0; }
  public get vr(): number { return Number(this.dash?.thermal.vrTemp) || 0; }
  public get rejPct(): number {
    const a = Number(this.dash?.performance.sharesAccepted) || 0, r = Number(this.dash?.performance.sharesRejected) || 0;
    return a + r > 0 ? (r / (a + r)) * 100 : 0;
  }
  /** Delivered 1 m hashrate vs theoretical (frequency x small cores x chips / 1000, GH/s). 0 = unknown. */
  public get healthPct(): number {
    const p = this.dash?.performance;
    const theo = p ? (Number(p.frequency) * Number(p.smallCoreCount) * Number(p.asicCount)) / 1000 : 0;
    const have = Number(p?.hashRate1m) || 0;
    return theo > 0 && have > 0 ? Math.min(120, (have / theo) * 100) : 0;
  }
  public get shareRtt(): { avg: number; max: number } {
    const st: any = (this.dash as any)?.stratum;
    return { avg: Number(st?.shareRttAvgMs) || 0, max: Number(st?.shareRttMaxMs) || 0 };
  }
  public get hwErr(): number | undefined { return hwErrPctOf(this.dash); }
  public setHeatPrice(v: any): void { const n = Number(v); this.heatPrice = n > 0 ? n : 0; try { localStorage.setItem('cfHeatPrice', String(this.heatPrice)); } catch { /* ignore */ } }
  /** All the electricity a miner draws ends up as heat in the room. */
  public get heatKwhMonth(): number { return (this.watts / this.wall / 1000) * 24 * 30; }
  public get heatValueMonth(): number { return this.heatKwhMonth * this.heatPrice; }
  public get costMonth(): number { return this.costDay * 30; }
  public monthOf(r: LabResult): number { return (r.watts / this.wall / 1000) * 24 * 30 * this.price; }
  public get costDay(): number { return (this.watts / this.wall / 1000) * 24 * this.price; }

  public jthOf(r: LabResult): number { return r.ths > 0 ? r.watts / r.ths : 0; }
  public wattsOf(r: LabResult): number { return r.watts; }

  /** Ring: 12 J/TH (excellent) fills it, 25 J/TH empties it. */
  public ring(j: number): string {
    const C = 263.9, span = C * 0.75;
    const pct = Math.max(0, Math.min(1, (25 - j) / 13));
    return `${(pct * span).toFixed(1)} ${C}`;
  }
  public jthTone(j: number): string { return j <= 0 ? '' : j < 15 ? 'ok' : j < 18 ? '' : j < 22 ? 'warn' : 'crit'; }

  public get isRunning(): boolean { return this.lab.running; }
  public get plan(): { freq: number; volt: number }[] { return this.start ? this.lab.buildPlan(this.cfg, this.start) : []; }
  public get planMinutes(): number { return Math.round(this.lab.estimateSeconds(this.plan, this.cfg.preset) / 60); }
  public get phaseLeft(): number {
    const s = this.state; if (!s.phaseStart) { return 0; }
    return Math.max(0, Math.round(s.phaseSec - (this.now - s.phaseStart) / 1000));
  }
  public get phasePct(): number {
    const s = this.state; if (!s.phaseStart || !s.phaseSec) { return 0; }
    return Math.max(0, Math.min(100, ((this.now - s.phaseStart) / 1000 / s.phaseSec) * 100));
  }
  public fmtSec(n: number): string { const m = Math.floor(n / 60); return `${m}:${String(n % 60).padStart(2, '0')}`; }

  /** Sweep results that held up: no stop reason, hashrate and rejects fine. */
  public get stable(): LabResult[] {
    return this.results.filter(r => (r.verdict === 'ok' || r.verdict === 'baseline') && r.ths > 0 && r.rejPct <= 1.0 && r.lossPct <= 2);
  }
  /** Built-in presets picked from your own sweep results (only settings that held up). */
  public get quickPresets(): { name: string; why: string; r: LabResult }[] {
    const all = this.stable;
    const s = all.filter(r => this.chipOk(r));
    if (!s.length) { return []; }
    const b = s.reduce((a, c) => this.jthOf(c) < this.jthOf(a) ? c : a);
    const bj = this.jthOf(b);
    const balanced = s.filter(r => this.jthOf(r) <= bj * 1.05).reduce((a, c) => c.ths > a.ths ? c : a, b);
    const quiet = s.reduce((a, c) => (c.watts < a.watts || (c.watts === a.watts && c.asicTemp < a.asicTemp)) ? c : a, s[0]);
    return [
      { name: 'Max efficiency', why: 'Lowest J/TH that held up', r: b },
      { name: 'Balanced', why: 'Fastest within 5% of the best efficiency', r: balanced },
      { name: 'Quiet', why: 'Lowest power, so the least heat and fan noise', r: quiet },
    ];
  }
  /** The worst chip is not clearly worse than at the starting setting (more than 1 point). */
  public chipOk(r: LabResult): boolean {
    const base = this.reference?.worstChipPct;
    return r.worstChipPct === undefined || base === undefined || r.worstChipPct <= base + 1.0;
  }
  public get skippedForChip(): number { return this.stable.filter(r => !this.chipOk(r)).length; }
  public applyPreset(p: { name: string; r: LabResult }): void {
    const cur = this.start ? `${this.start.frequency} MHz / ${this.start.coreVoltage} mV` : 'the current setting';
    if (!window.confirm(`Apply "${p.name}"? Change ${cur} to ${p.r.freq} MHz / ${p.r.volt} mV. You can change it back any time.`)) { return; }
    void this.apply(p.r);
  }
  public get best(): LabResult | null {
    const s = this.stable; if (!s.length) { return null; }
    return s.reduce((a, b) => this.jthOf(b) < this.jthOf(a) ? b : a);
  }
  /** Reference: the latest baseline measurement (the settings before tuning). */
  public get reference(): LabResult | null {
    for (let i = this.results.length - 1; i >= 0; i--) { if (this.results[i].verdict === 'baseline') { return this.results[i]; } }
    return null;
  }
  public get saving(): { w: number; pct: number; perMonth: number } | null {
    const b = this.best, r = this.reference; if (!b || !r || b === r) { return null; }
    const dj = this.jthOf(r) - this.jthOf(b); if (dj <= 0) { return null; }
    const w = dj * b.ths;
    return { w, pct: (dj / this.jthOf(r)) * 100, perMonth: (w / this.wall / 1000) * 24 * 30 * this.price };
  }
  /** Map mode overview: for each frequency tried, the lowest voltage that held up and its J/TH. */
  public get mapRows(): { freq: number; volt: number; jth: number; ths: number; watts: number }[] {
    const by = new Map<number, LabResult>();
    for (const r of this.stable) {
      const c = by.get(r.freq);
      if (!c || r.volt < c.volt) { by.set(r.freq, r); }
    }
    return [...by.values()].sort((a, b) => b.freq - a.freq)
      .map(r => ({ freq: r.freq, volt: r.volt, jth: this.jthOf(r), ths: r.ths, watts: r.watts }));
  }
  public get maxJth(): number { return Math.max(1, ...this.results.map(r => this.jthOf(r))); }
  public isCurrent(r: LabResult): boolean { return !!this.start && r.freq === this.start.frequency && r.volt === this.start.coreVoltage; }
  public get recent(): LabResult[] { return [...this.results].reverse(); }

  public verdictText(v: string): string {
    return ({ baseline: 'START', ok: 'STABLE', marginal: 'MARGINAL', hot: 'TOO HOT', 'lost-hash': 'LOST HASHRATE', rejects: 'REJECTS', aborted: 'ABORTED' } as any)[v] || v;
  }
  public verdictTone(v: string): string { return v === 'ok' || v === 'baseline' ? 'ok' : v === 'marginal' ? 'warn' : 'bad'; }
  public fmtDate(ts: number): string { const d = new Date(ts); return d.toLocaleDateString([], { day: '2-digit', month: 'short' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }

  public setMode(m: LabMode): void { this.cfg.mode = m; this.saveCfg(); }
  public saveCfg(): void {
    CfLabService.saveConfig(this.cfg);
  }

  // ── actions ──
  public async begin(): Promise<void> {
    if (!this.start || this.lab.running) { return; }
    this.saveCfg();
    const s = this.dash;
    const st: LabStart = {
      ...this.start,
      overheatTemp: Number(s?.system.overheatTemp) || 0,
      vrOverheatTemp: Number(s?.system.vrOverheatTemp) || 0,
    };
    this.lab.start(this.cfg, st).then(() => this.loadSettings());
  }
  public end(): void { this.lab.stop(); }

  public async apply(r: LabResult): Promise<void> {
    if (this.lab.running || this.busy) { return; }
    this.busy = true;
    try {
      if (!(await this.lab.ensureAuth())) { this.busy = false; return; }
      await this.lab.applySetting(r.freq, r.volt, true);
      this.toastr.success(`${r.freq} MHz / ${r.volt} mV applied. Give it a few minutes, then watch hashrate and rejects.`, 'Applied');
      await this.loadSettings();
    } catch {
      this.toastr.danger('Could not change settings. If one-time passwords are on, log in first on the Security page and remember for 24 hours.', 'Failed');
    }
    this.busy = false;
  }

  // ── apply and watch: put a setting on, watch it for an hour, go back by itself if it misbehaves ──
  public soak: { active: boolean; r: LabResult | null; prev: { freq: number; volt: number } | null; endAt: number; msg: string } = { active: false, r: null, prev: null, endAt: 0, msg: '' };
  public get soakLeft(): number { return Math.max(0, Math.round((this.soak.endAt - this.now) / 60000)); }
  public stopSoak(): void { this.soak.active = false; }

  public async applyAndSoak(r: LabResult): Promise<void> {
    if (this.lab.running || this.busy || this.soak.active || !this.start) { return; }
    const prev = { freq: this.start.frequency, volt: this.start.coreVoltage };
    this.busy = true;
    try {
      if (!(await this.lab.ensureAuth())) { this.busy = false; return; }
      await this.lab.applySetting(r.freq, r.volt, true);
    } catch {
      this.toastr.danger('Could not change settings.', 'Failed');
      this.busy = false;
      return;
    }
    this.busy = false;
    this.soak = { active: true, r, prev, endAt: Date.now() + 60 * 60000, msg: 'Settling…' };
    const limitTemp = Math.min(this.cfg.tempLimit, (Number(this.dash?.system.overheatTemp) || 0) > 0 ? Number(this.dash?.system.overheatTemp) - 8 : this.cfg.tempLimit);
    const t0 = Date.now();
    let bad = 0, why = '';
    while (this.soak.active && !this.gone && Date.now() < this.soak.endAt) {
      await new Promise(res => setTimeout(res, 30000));
      if (!this.soak.active || this.gone) { break; }
      await this.poll();
      if (this.offline) { continue; }
      if (Date.now() - t0 < 5 * 60000) { this.soak.msg = 'Settling…'; continue; }
      const low = r.ths > 0 && this.ths < r.ths * 0.92;
      const hot = this.asic >= limitTemp || this.vr >= (Number(this.dash?.system.vrOverheatTemp) > 0 ? Number(this.dash?.system.vrOverheatTemp) - 10 : 85);
      const errs = (this.hwErr ?? 0) > 3;
      const rej = this.rejPct > 3;
      if (low || hot || errs || rej) {
        bad++;
        why = hot ? 'it got too hot' : errs ? 'ASIC errors went over 3%' : rej ? 'rejects went over 3%' : 'hashrate fell more than 8% below the test result';
      } else { bad = Math.max(0, bad - 1); }
      this.soak.msg = bad ? `Warning ${bad}/6: ${why}` : `Looking good. ${this.hwErr !== undefined ? 'ASIC errors ' + this.hwErr.toFixed(1) + '%, ' : ''}rejects ${this.rejPct.toFixed(1)}%.`;
      if (bad >= 6) {
        try { await this.lab.applySetting(prev.freq, prev.volt, true); this.toastr.warning(`${r.freq} MHz / ${r.volt} mV did not hold up (${why}). Your previous ${prev.freq} MHz / ${prev.volt} mV is back on.`, 'Went back'); }
        catch { this.toastr.danger(`It did not hold up (${why}) and the old setting could not be restored. Set ${prev.freq} MHz / ${prev.volt} mV by hand.`, 'Restore failed'); }
        this.soak.active = false;
        await this.loadSettings();
        return;
      }
    }
    if (this.soak.active && !this.gone) { this.toastr.success(`${r.freq} MHz / ${r.volt} mV held steady for an hour.`, 'Passed'); }
    this.soak.active = false;
    await this.loadSettings();
  }

  public async restoreStart(): Promise<void> {
    this.busy = true;
    await this.lab.ensureAuth();
    const ok = await this.lab.restorePending();
    this.busy = false;
    if (ok) { this.toastr.success('Your original settings are back.', 'Restored'); this.loadSettings(); }
    else { this.toastr.danger('Could not restore. Set the values in Settings.', 'Failed'); }
  }

  public async stock(): Promise<void> {
    if (!this.defaults.freq || this.lab.running) { return; }
    await this.apply({ freq: this.defaults.freq, volt: this.defaults.volt } as LabResult);
  }

  public clear(): void { this.lab.clearResults(); }
  /** Download every logged measurement as a CSV file (opens in Excel). */
  public exportCsv(): void {
    const head = ['time', 'freq_mhz', 'volt_mv', 'watts', 'ths', 'j_per_th', 'asic_c', 'vr_c', 'shares', 'reject_pct', 'hw_error_pct', 'worst_chip_pct', 'verdict'];
    const rows = this.results.map(r => [new Date(r.ts).toISOString(), r.freq, r.volt, r.watts, r.ths, r.jth, r.asicTemp, r.vrTemp, r.shares, r.rejPct, r.hwErrPct ?? '', r.worstChipPct ?? '', r.verdict]);
    const csv = [head, ...rows].map(row => row.join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = fileName('lab-results', 'csv');
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ── profiles ──
  private m2t(m: number): string { return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; }
  private t2m(t: string): number { const [h, m] = (t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); }
  private saveProfiles(): void { try { localStorage.setItem('cfProfiles', JSON.stringify(this.profiles)); } catch { /* ignore */ } }
  public addProfile(freq: number, volt: number): void {
    const name = (this.newName || '').trim().slice(0, 20) || `${freq} MHz / ${volt} mV`;
    if (!freq || !volt) { return; }
    this.profiles = [...this.profiles.filter(p => p.name !== name), { name, freq, volt }].slice(-12);
    this.newName = ''; this.saveProfiles();
    this.toastr.success(`Saved "${name}".`, 'Profile saved');
  }
  public saveCurrentProfile(): void { if (this.start) { this.addProfile(this.start.frequency, this.start.coreVoltage); } }
  public saveBestProfile(): void { const b = this.best; if (b) { this.addProfile(b.freq, b.volt); } }
  public removeProfile(i: number): void { this.profiles = this.profiles.filter((_, k) => k !== i); this.saveProfiles(); }
  public applyProfile(p: { freq: number; volt: number }): Promise<void> { return this.apply({ freq: p.freq, volt: p.volt } as LabResult); }
  public isActiveProfile(p: { freq: number; volt: number }): boolean { return !!this.start && p.freq === this.start.frequency && p.volt === this.start.coreVoltage; }

  // ── lottery odds (solo mining) and lifetime totals ──
  public get netDiff(): number {
    const h = this.dash?.coinbase?.blockHeaders?.find(x => Number(x.networkDifficulty) > 0)?.networkDifficulty;
    const p = this.dash?.stratum?.pools?.find(x => Number(x.networkDifficulty) > 0)?.networkDifficulty;
    return Number(h ?? p) || 0;
  }
  private get lambdaPerSec(): number {
    const gh = Number(this.dash?.performance.hashRate10m) || Number(this.dash?.performance.hashRate1m) || 0;
    return this.netDiff > 0 && gh > 0 ? (gh * 1e9) / (this.netDiff * 4294967296) : 0;
  }
  private oneIn(seconds: number): string {
    const l = this.lambdaPerSec;
    if (l <= 0) { return '-'; }
    const p = -Math.expm1(-l * seconds);
    const n = 1 / p;
    return n >= 1e6 ? (n / 1e6).toFixed(1) + ' million' : Math.round(n).toLocaleString('en-GB');
  }
  public get oddsDay(): string { return this.oneIn(86400); }
  public get oddsYear(): string { return this.oneIn(365 * 86400); }
  public get yearsToBlock(): string {
    const l = this.lambdaPerSec;
    if (l <= 0) { return '-'; }
    const y = 1 / l / (365 * 86400);
    return y >= 100 ? Math.round(y).toLocaleString('en-GB') : y.toFixed(1);
  }
  public get bestVsNetwork(): number { return this.netDiff > 0 ? ((Number(this.dash?.performance.bestDiff) || 0) / this.netDiff) * 100 : 0; }
  /** 0-100: where your best share sits between the pool's share difficulty and a whole block (log scale). */
  public get jackpotPct(): number {
    const best = Number(this.dash?.performance.bestDiff) || 0;
    const pd = Number(this.dash?.stratum?.pools?.find(x => (x as any).connected)?.poolDifficulty) || 1000;
    if (best <= 0 || this.netDiff <= pd) { return 0; }
    return Math.max(0, Math.min(100, ((Math.log10(best) - Math.log10(pd)) / (Math.log10(this.netDiff) - Math.log10(pd))) * 100));
  }
  public get bestDiffNow(): number { return Number(this.dash?.performance.bestDiff) || 0; }
  public get fiat(): { code: string; symbol: string } {
    const c = String(this.currency || '');
    return c.includes('$') ? { code: 'USD', symbol: '$' } : c.includes('€') ? { code: 'EUR', symbol: '€' } : { code: 'GBP', symbol: '£' };
  }
  public get btcPrice(): number { return Number(this.market.prices$.value?.[this.fiat.code]) || 0; }
  public get rewardBtc(): number {
    const sats = Number(this.dash?.coinbase?.blockHeaders?.find(x => Number(x.coinbaseValueTotalSatoshis) > 0)?.coinbaseValueTotalSatoshis) || 312500000;
    return sats / 1e8;
  }
  /** true when the pool's block difficulty is far from Bitcoin's, so it is probably another coin and the Bitcoin price does not apply */
  public get notBitcoin(): boolean {
    const b = this.market.btcDiff$.value;
    return b > 0 && this.netDiff > 0 && (this.netDiff / b < 0.5 || this.netDiff / b > 2);
  }
  /** The pool's own estimate in BTC per TH/s per day (from its dashboard). Used when the pool is not solo Bitcoin, e.g. a multi-coin pool. */
  public poolEst = 0;
  public setPoolEst(v: any): void { const n = Number(v); this.poolEst = n > 0 && n < 1 ? n : 0; try { if (this.poolEst > 0) { localStorage.setItem('cfPoolEst', String(this.poolEst)); } else { localStorage.removeItem('cfPoolEst'); } } catch { /* ignore */ } }
  public get poolEstDay(): number { return this.ths * this.poolEst * this.btcPrice; }
  public get poolEstVsCostPct(): number { return this.costDay > 0 ? (this.poolEstDay / this.costDay) * 100 : 0; }
  /** Expected (average) return per day = chance per day x block reward. */
  public get expectedReturnDay(): number { return this.lambdaPerSec * 86400 * this.rewardBtc * this.btcPrice; }
  public get returnVsCostPct(): number { return this.costDay > 0 ? (this.expectedReturnDay / this.costDay) * 100 : 0; }
  public retargetText(ms: number): string {
    const d = Math.floor(ms / 86400000), h = Math.floor((ms % 86400000) / 3600000);
    return d > 0 ? `${d} d ${h} h` : `${h} h`;
  }
  public get lifeDays(): number { return (Number(this.dash?.system.lifetimeUptime) || 0) / 86400; }
  public get lifeKwh(): number { return (Number(this.dash?.system.lifetimeEnergyWh) || 0) / 1000; }
  public get lifeCost(): number { return (this.lifeKwh / this.wallFactor) * this.price; }

  // ── tariff: cost per day when the price changes through the day ──
  /** Cheap-rate hours of common fixed-band tariffs. Only the hours are filled in: enter the rate from your own bill. */
  public readonly tariffPresets: { name: string; start: string; end: string }[] = [
    { name: 'E.ON Next Drive (12am to 6am)', start: '00:00', end: '06:00' },
    { name: 'E.ON Next Pumped (10pm to 6am)', start: '22:00', end: '06:00' },
    { name: 'Economy 7 style (12:30am to 7:30am)', start: '00:30', end: '07:30' },
    { name: 'Octopus Go style (12:30am to 5:30am)', start: '00:30', end: '05:30' },
  ];
  public pickTariffPreset(ev: Event): void {
    const i = Number((ev.target as HTMLSelectElement).value);
    const p = this.tariffPresets[i];
    if (p) { this.tariff.start = p.start; this.tariff.end = p.end; this.tariff.on = true; this.saveTariff(); }
    (ev.target as HTMLSelectElement).value = '-1';
  }

  // ── Octopus Agile (UK, optional): live half-hourly prices fetched by this browser only ──
  public agileRegions: { code: string; name: string }[] = [
    { code: 'A', name: 'Eastern England' }, { code: 'B', name: 'East Midlands' }, { code: 'C', name: 'London' },
    { code: 'D', name: 'Merseyside and North Wales' }, { code: 'E', name: 'West Midlands' }, { code: 'F', name: 'North East England' },
    { code: 'G', name: 'North West England' }, { code: 'H', name: 'Southern England' }, { code: 'J', name: 'South East England' },
    { code: 'K', name: 'South Wales' }, { code: 'L', name: 'South West England' }, { code: 'M', name: 'Yorkshire' },
    { code: 'N', name: 'Southern Scotland' }, { code: 'P', name: 'Northern Scotland' }];
  public agileRegion = (() => { try { return localStorage.getItem('cfAgileRegion') || 'G'; } catch { return 'G'; } })();
  public agileStatus = '';
  public agile: { now: number; avg24: number; best: { from: Date; avg: number } | null; hourCostNow: number } | null = null;
  public setAgileRegion(v: string): void { this.agileRegion = v; try { localStorage.setItem('cfAgileRegion', v); } catch { /* ignore */ } this.agile = null; }
  /** Asks api.octopus.energy (public prices, no account) for the next ~24 h. Plain fetch, so no miner login token is sent. */
  public async fetchAgile(): Promise<void> {
    this.agileStatus = 'Fetching...'; this.agile = null;
    try {
      const from = new Date(Math.floor(Date.now() / 1800000) * 1800000);
      const to = new Date(from.getTime() + 24 * 3600000);
      const url = 'https://api.octopus.energy/v1/products/AGILE-24-10-01/electricity-tariffs/E-1R-AGILE-24-10-01-' + this.agileRegion +
        '/standard-unit-rates/?page_size=100&period_from=' + from.toISOString() + '&period_to=' + to.toISOString();
      const r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) { throw new Error('HTTP ' + r.status); }
      const j = await r.json();
      const slots: { from: Date; p: number }[] = (j.results || []).map((x: any) => ({ from: new Date(x.valid_from), p: Number(x.value_inc_vat) }))
        .filter((x: any) => isFinite(x.p)).sort((a: any, b: any) => a.from.getTime() - b.from.getTime());
      if (slots.length < 6) { throw new Error('too few prices returned'); }
      const avg = (a: { p: number }[]) => a.reduce((t, x) => t + x.p, 0) / a.length;
      let best: { from: Date; avg: number } | null = null;
      for (let i = 0; i + 6 <= slots.length; i++) {
        const a = avg(slots.slice(i, i + 6));
        if (!best || a < best.avg) { best = { from: slots[i].from, avg: a }; }
      }
      const now = slots[0].p;
      this.agile = { now, avg24: avg(slots), best, hourCostNow: (this.watts / this.wall / 1000) * now / 100 };
      this.agileStatus = '';
    } catch (e: any) { this.agileStatus = 'Could not get prices (' + (e?.message || 'network') + '). Check this browser can reach api.octopus.energy.'; }
  }

  public saveTariff(): void { try { localStorage.setItem('cfTariff', JSON.stringify(this.tariff)); } catch { /* ignore */ } }
  private inWin(min: number, start: number, end: number): boolean {
    return start === end ? true : start < end ? (min >= start && min < end) : (min >= start || min < end);
  }
  private priceAt(min: number): number {
    return this.tariff.on && this.tariff.offPrice > 0 && this.inWin(min, this.t2m(this.tariff.start), this.t2m(this.tariff.end)) ? this.tariff.offPrice : this.price;
  }
  /** Board watts inside the eco window: a saved Lab result at that setting if there is one, otherwise power scales with frequency x voltage squared. */
  public get ecoWatts(): number {
    const f = this.eco.freq, v = this.eco.volt, cf = this.dash?.performance.frequency, cv = this.start?.coreVoltage;
    if (!f || !v || !cf || !cv) { return this.watts; }
    const hit = this.results.filter(r => r.freq === f && r.volt === v && r.watts > 0 && r.ths > 0).pop();
    return hit ? hit.watts : this.watts * (f / cf) * Math.pow(v / cv, 2);
  }
  public get scheduleActive(): boolean { return this.tariff.on && this.tariff.offPrice > 0 || this.eco.enabled; }
  /** Cost of one day of your real pattern: tariff bands and the eco window together. */
  public get costDaySchedule(): number {
    const es = this.t2m(this.eco.start), ee = this.t2m(this.eco.end);
    const wEco = this.ecoWatts;
    let sum = 0;
    for (let m = 0; m < 1440; m++) {
      const w = this.eco.enabled && this.eco.freq > 0 && this.inWin(m, es, ee) ? wEco : this.watts;
      sum += (w / this.wall / 1000 / 60) * this.priceAt(m);
    }
    return sum;
  }
  public get tariffSavingMonth(): number { return (this.costDay - this.costDaySchedule) * 30; }

  // ── eco window ──
  public pickEco(i: number): void { const p = this.profiles[i]; this.eco.idx = i; if (p) { this.eco.freq = p.freq; this.eco.volt = p.volt; } }
  public async saveQuiet(): Promise<void> {
    const max = Math.round(Number(this.quiet.max));
    if (!(max >= 20 && max <= 100)) { this.toastr.warning('Fan limit must be between 20 and 100 %.', 'Quiet hours'); return; }
    this.busy = true;
    try {
      if (!(await this.lab.ensureAuth())) { this.busy = false; return; }
      await firstValueFrom(this.system.updateSettingsV2('', {
        quietEnabled: this.quiet.enabled, quietStart: this.t2m(this.quiet.start), quietEnd: this.t2m(this.quiet.end), quietMax: max,
      }));
      this.toastr.success(this.quiet.enabled ? 'Fans will be limited during those hours.' : 'Quiet hours are off.', 'Saved');
    } catch { this.toastr.danger('Could not save quiet hours.', 'Failed'); }
    this.busy = false;
  }
  public async saveEco(): Promise<void> {
    if (this.eco.enabled && (!this.eco.freq || !this.eco.volt)) { this.toastr.warning('Pick a profile to use inside the window first.', 'Eco window'); return; }
    this.busy = true;
    try {
      if (!(await this.lab.ensureAuth())) { this.busy = false; return; }
      await firstValueFrom(this.system.updateSettingsV2('', {
        ecoWinEnabled: this.eco.enabled, ecoWinStart: this.t2m(this.eco.start), ecoWinEnd: this.t2m(this.eco.end),
        ecoWinFreq: this.eco.freq, ecoWinVolt: this.eco.volt,
      }));
      this.toastr.success(this.eco.enabled ? 'The miner will switch by itself at those times.' : 'Eco window is off.', 'Saved');
    } catch { this.toastr.danger('Could not save the eco window.', 'Failed'); }
    this.busy = false;
  }

  /** Plain-language health checks built from data the page already has. */
  public get checks(): { title: string; text: string; tone: string }[] {
    const out: { title: string; text: string; tone: string }[] = [];
    const d = this.dash;
    out.push(this.otpOn
      ? { title: 'One-time password is on', text: 'Changing settings, updating firmware and restarting all need your code.', tone: 'ok' }
      : { title: 'One-time password is off', text: 'Anyone on your network can change settings or flash firmware. Turn it on in Security.', tone: 'warn' });
    const pools = d?.stratum.pools?.filter(p => p.active || p.connected) || [];
    if (pools.length) {
      const enc = pools.every(p => p.encrypted);
      out.push(enc
        ? { title: 'Pool connection is encrypted', text: 'Your work and payout address are protected on the way to the pool.', tone: 'ok' }
        : { title: 'Pool connection is not encrypted', text: 'Use the pool\'s TLS port (tick TLS in Settings) if it offers one.', tone: 'warn' });
      const ping = Math.max(...pools.map(p => Number(p.pingRtt) || 0));
      if (ping > 0) {
        out.push(ping < 100
          ? { title: `Pool latency ${ping.toFixed(0)} ms`, text: 'Low latency means fewer stale shares.', tone: 'ok' }
          : { title: `Pool latency ${ping.toFixed(0)} ms`, text: 'Try a closer pool server; slow answers waste shares.', tone: 'warn' });
      }
    }
    if (d) {
      const vin = Number(d.power.voltage) || 0;
      if (vin > 0) {
        out.push(vin >= 11.6
          ? { title: `Input ${vin.toFixed(2)} V`, text: 'Power supply voltage is healthy.', tone: 'ok' }
          : { title: `Input ${vin.toFixed(2)} V`, text: 'Low. A weak supply or thin cable can cause drops and crashes. Check the PSU and cable.', tone: 'warn' });
      }
      const vr = Number(d.thermal.vrTemp) || 0;
      if (vr >= 70) { out.push({ title: `VR ${vr.toFixed(0)} °C`, text: 'The voltage regulator is hot. It is usually the first thing to limit a miner; improve airflow over it.', tone: 'warn' }); }
      out.push(this.rejPct < 1
        ? { title: `Rejects ${this.rejPct.toFixed(2)}%`, text: 'Healthy. Under 1% is the goal.', tone: 'ok' }
        : { title: `Rejects ${this.rejPct.toFixed(2)}%`, text: 'High. Check pool latency, and undo any recent voltage or frequency change.', tone: this.rejPct > 2.5 ? 'bad' : 'warn' });
      const hw = this.hwErr;
      if (hw !== undefined) {
        out.push(hw < 1
          ? { title: `ASIC errors ${hw.toFixed(2)}%`, text: 'Healthy. Under 1% means the chips are comfortable at this voltage and speed.', tone: 'ok' }
          : { title: `ASIC errors ${hw.toFixed(2)}%`, text: 'Over 1% sustained is a warning, over 2% is losing hashrate. Raise voltage a step or lower frequency.', tone: hw > 2 ? 'bad' : 'warn' });
        const chips = d.performance.chips || [];
        const rates = chips.map(c => { const t = (Number(c.hashRate) || 0) + (Number(c.errorHashRate) || 0); return t > 0 ? (Number(c.errorHashRate) || 0) / t * 100 : 0; });
        const sorted = [...rates].sort((a, b) => a - b);
        const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
        const worst = Math.max(0, ...rates);
        if (rates.length > 1 && worst > 1 && worst > med * 3) {
          out.push({ title: `Chip ${rates.indexOf(worst) + 1} errors ${worst.toFixed(1)}%`, text: 'One chip is worse than the others. If it stays that way at every voltage it is a slightly weaker chip, or has poorer cooling or paste, and no setting will fix it. Only act if it keeps getting worse.', tone: 'warn' });
        }
      }
      if (this.asic > 0) {
        out.push(this.asic < 45
          ? { title: `ASIC ${this.asic.toFixed(0)} °C`, text: 'Cool. You may be able to slow the fan and save a little power and noise.', tone: 'info' }
          : this.asic <= 62
            ? { title: `ASIC ${this.asic.toFixed(0)} °C`, text: 'In the sweet spot for efficiency.', tone: 'ok' }
            : { title: `ASIC ${this.asic.toFixed(0)} °C`, text: 'Running warm. Check airflow before undervolting further.', tone: 'warn' });
      }
    }
    if (this.start && this.defaults.freq) {
      const stock = this.start.frequency === this.defaults.freq && this.start.coreVoltage === this.defaults.volt;
      out.push(stock
        ? { title: 'Running stock settings', text: 'A voltage sweep above may find a lower setting that gives the same hashrate.', tone: 'info' }
        : { title: 'Custom frequency or voltage', text: `Stock is ${this.defaults.freq} MHz / ${this.defaults.volt} mV. Run a 24 hour check before relying on it.`, tone: 'info' });
    }
    out.push(this.schedOn
      ? { title: 'Mining schedule is on', text: 'Good for cheap-rate hours. Check the times match your tariff.', tone: 'ok' }
      : { title: 'No mining schedule', text: 'If your tariff has cheap hours, a schedule in Settings can cut your bill most.', tone: 'info' });
    if (!this.fanAuto) { out.push({ title: 'Fan is on manual', text: 'Automatic fan control adapts to temperature and is usually safer.', tone: 'warn' }); }
    return out;
  }
}
