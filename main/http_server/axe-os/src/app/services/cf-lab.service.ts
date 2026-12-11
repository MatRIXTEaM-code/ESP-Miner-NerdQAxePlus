import { Injectable, NgZone } from '@angular/core';
import { BehaviorSubject, firstValueFrom } from 'rxjs';
import { TranslateService } from '@ngx-translate/core';
import { SystemService } from './system.service';
import { OtpAuthService } from './otp-auth.service';
import { IDashboardV2 } from '../models/IDashboardV2';

export type LabMode = 'measure' | 'voltage' | 'frequency' | 'both' | 'map';
export type LabPreset = 'quick' | 'standard' | 'thorough';
export type LabVerdict = 'baseline' | 'ok' | 'marginal' | 'hot' | 'lost-hash' | 'rejects' | 'aborted';
export type LabPhase = 'idle' | 'settle' | 'measure' | 'restoring' | 'done' | 'stopped' | 'error';

export interface LabConfig {
  mode: LabMode;
  stepMv: number;
  floorMv: number;      // lowest core voltage to try (voltage mode)
  stepMhz: number;
  floorMhz: number;     // lowest frequency to try (frequency mode)
  preset: LabPreset;
  tempLimit: number;    // ASIC temperature that stops the sweep
}

export interface LabStart {
  frequency: number;
  coreVoltage: number;
  absMinCoreVoltage: number;
  overheatTemp: number;
  vrOverheatTemp: number;
}

export interface LabResult {
  ts: number;
  freq: number;
  volt: number;
  watts: number;        // board-reported
  ths: number;
  jth: number;          // board watts / TH/s
  asicTemp: number;
  vrTemp: number;
  shares: number;
  rejPct: number;
  lossPct: number;      // hashrate shortfall versus what the setting should give
  cvPct?: number;       // hashrate steadiness during the measurement (spread as % of the average; lower is steadier)
  worstChipPct?: number; // error share of the single worst chip, % (older results have none)
  hwErrPct?: number;    // ASIC hardware error share of all hashing work, % (older results have none)
  verdict: LabVerdict;
}

export interface LabState {
  phase: LabPhase;
  idx: number;
  total: number;
  step?: { freq: number; volt: number };
  phaseStart: number;
  phaseSec: number;
  live?: { watts: number; ths: number; temp: number; vr: number };
  message: string;
  startFreq: number;
  startVolt: number;
}

export const LAB_PRESETS: Record<LabPreset, { settle: number; measure: number; label: string }> = {
  quick:    { settle: 120, measure: 180, label: 'Quick (2 + 3 min per step)' },
  standard: { settle: 180, measure: 420, label: 'Standard (3 + 7 min per step)' },
  thorough: { settle: 300, measure: 900, label: 'Thorough (5 + 15 min per step)' },
};

const LS_RESULTS = 'cfLabResults';
const LS_ACTIVE = 'cfLabActive';
const LS_CFG = 'cfLabCfg';

/**
 * Efficiency Lab engine. Runs in the browser: it changes only frequency and
 * core voltage through the normal settings API, never above the values the
 * miner had when the sweep started, and always puts the starting values back.
 * Power comes from the miner's own sensors (no smart plug needed).
 */
/** Hardware error % = error hashrate / (valid + error), summed over all ASICs. Undefined when unknown. */
export function hwErrPctOf(d: IDashboardV2 | null | undefined): number | undefined {
  const chips = d?.performance?.chips;
  if (!chips?.length) { return undefined; }
  let v = 0, e = 0;
  for (const c of chips) { v += Number(c.hashRate) || 0; e += Number(c.errorHashRate) || 0; }
  return v + e > 0 ? (e / (v + e)) * 100 : undefined;
}

/** Error % of the single worst chip. Undefined when unknown or only one chip. */
export function worstChipPctOf(d: IDashboardV2 | null | undefined): number | undefined {
  const chips = d?.performance?.chips;
  if (!chips || chips.length < 2) { return undefined; }
  let worst: number | undefined;
  for (const c of chips) {
    const v = Number(c.hashRate) || 0, e = Number(c.errorHashRate) || 0;
    if (v + e <= 0) { continue; }
    const p = (e / (v + e)) * 100;
    if (worst === undefined || p > worst) { worst = p; }
  }
  return worst;
}

@Injectable({ providedIn: 'root' })
export class CfLabService {
  public readonly state$ = new BehaviorSubject<LabState>(this.idle());
  public readonly results$ = new BehaviorSubject<LabResult[]>([]);
  /** Set when an earlier sweep may have left the miner on a test setting. */
  public readonly pending$ = new BehaviorSubject<{ freq: number; volt: number } | null>(null);

  public running = false;
  private cancel = false;

  constructor(
    private system: SystemService,
    private otpAuth: OtpAuthService,
    private translate: TranslateService,
    private zone: NgZone,
  ) {
    try {
      this.results$.next(JSON.parse(localStorage.getItem(LS_RESULTS) || '[]'));
      const a = JSON.parse(localStorage.getItem(LS_ACTIVE) || 'null');
      if (a && a.freq && a.volt) { this.pending$.next(a); }
    } catch { /* ignore */ }
  }

  public static loadConfig(): Partial<LabConfig> {
    try { return JSON.parse(localStorage.getItem(LS_CFG) || '{}'); } catch { return {}; }
  }

  public static saveConfig(c: LabConfig): void {
    try { localStorage.setItem(LS_CFG, JSON.stringify(c)); } catch { /* ignore */ }
  }

  private idle(): LabState {
    return { phase: 'idle', idx: 0, total: 0, phaseStart: 0, phaseSec: 0, message: '', startFreq: 0, startVolt: 0 };
  }

  private set(p: Partial<LabState>): void {
    this.zone.run(() => this.state$.next({ ...this.state$.value, ...p }));
  }

  private saveResults(): void {
    try { localStorage.setItem(LS_RESULTS, JSON.stringify(this.results$.value.slice(-200))); } catch { /* ignore */ }
  }

  public clearResults(): void {
    this.results$.next([]);
    this.saveResults();
  }

  public buildPlan(cfg: LabConfig, s: LabStart): { freq: number; volt: number; seg?: number }[] {
    const plan: { freq: number; volt: number; seg?: number }[] = [{ freq: s.frequency, volt: s.coreVoltage }];
    if (cfg.mode === 'map') {
      // Map mode: three frequencies (current, one step down, two steps down). At each one the voltage is
      // stepped down until it stops being stable, then the next frequency starts.
      const fFloor = Math.max(cfg.floorMhz, 300), vFloor = Math.max(cfg.floorMv, s.absMinCoreVoltage || 0);
      plan.length = 0;
      for (let k = 0; k < 3; k++) {
        const f = s.frequency - k * cfg.stepMhz;
        if (f < fFloor) { break; }
        let n = 0;
        for (let v = s.coreVoltage; v >= vFloor && n < 7; v -= cfg.stepMv, n++) {
          plan.push({ freq: f, volt: v, seg: k });
        }
      }
    } else if (cfg.mode === 'voltage') {
      const floor = Math.max(cfg.floorMv, s.absMinCoreVoltage || 0);
      for (let v = s.coreVoltage - cfg.stepMv; v >= floor && plan.length < 12; v -= cfg.stepMv) {
        plan.push({ freq: s.frequency, volt: v });
      }
    } else if (cfg.mode === 'both') {
      // lower frequency and voltage together: each step drops both
      const fFloor = Math.max(cfg.floorMhz, 300), vFloor = Math.max(cfg.floorMv, s.absMinCoreVoltage || 0);
      for (let k = 1; plan.length < 12; k++) {
        const f = s.frequency - k * cfg.stepMhz, v = s.coreVoltage - k * cfg.stepMv;
        if (f < fFloor || v < vFloor) { break; }
        plan.push({ freq: f, volt: v });
      }
    } else if (cfg.mode === 'frequency') {
      for (let f = s.frequency - cfg.stepMhz; f >= cfg.floorMhz && plan.length < 12; f -= cfg.stepMhz) {
        plan.push({ freq: f, volt: s.coreVoltage });
      }
    }
    return plan;
  }

  public estimateSeconds(plan: unknown[], preset: LabPreset): number {
    const p = LAB_PRESETS[preset];
    return plan.length * (p.settle + p.measure);
  }

  public stop(): void {
    if (this.running) { this.cancel = true; }
  }

  /** Authentication: changing settings needs a remembered OTP session when OTP is on. */
  public async ensureAuth(): Promise<boolean> {
    const info = await firstValueFrom(this.system.getIdentifyV2(''));
    if (!info?.otp) { return true; }
    const tok = this.otpAuth.getToken();
    if (tok && Date.now() < (parseInt(this.otpAuth.getExp(), 10) || 0)) { return true; }
    const r = await firstValueFrom(this.otpAuth.ensureOtp$(
      '', this.translate.instant('SECURITY.OTP_TITLE'), this.translate.instant('SECURITY.OTP_HINT'),
    ), { defaultValue: null as any });
    if (r === null) { return false; }
    if (r.totp) { return await this.otpAuth.sessionFromCode(r.totp); } // a sweep makes many changes: remember the login for 24 h
    return true;
  }

  public async applySetting(freq: number, volt: number, notify = false): Promise<void> {
    let last: any;
    for (let i = 0; i < 3; i++) {
      try {
        await firstValueFrom(this.system.updateSettingsV2('', { frequency: freq, coreVoltage: volt, notify }));
        return;
      } catch (e) { last = e; await this.sleep(2000); }
    }
    throw last;
  }

  /** Best effort: a short line to Discord. Never throws. */
  public async tellDiscord(text: string): Promise<void> {
    try { await firstValueFrom(this.system.notifyDiscord(text)); } catch { /* alerts off, rate limited or not allowed: ignore */ }
  }

  /** Put the miner back on the settings it had before a sweep. */
  public async restorePending(): Promise<boolean> {
    const p = this.pending$.value;
    if (!p) { return true; }
    try {
      await this.applySetting(p.freq, p.volt);
      try { localStorage.removeItem(LS_ACTIVE); } catch { /* ignore */ }
      this.zone.run(() => this.pending$.next(null));
      return true;
    } catch { return false; }
  }

  private sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

  public async start(cfg: LabConfig, s: LabStart): Promise<void> {
    if (this.running) { return; }
    LabServiceGuard.assert(cfg);
    if (!(await this.ensureAuth())) {
      this.set({ phase: 'error', message: 'The one-time code was not accepted. Wait for a fresh code from your authenticator app and press Start again.' });
      return;
    }
    const plan = this.buildPlan(cfg, s);
    this.running = true;
    this.cancel = false;
    const orig = { freq: s.frequency, volt: s.coreVoltage };
    try { localStorage.setItem(LS_ACTIVE, JSON.stringify(orig)); } catch { /* ignore */ }
    this.zone.run(() => this.pending$.next(orig));
    this.set({ ...this.idle(), phase: 'settle', total: plan.length, startFreq: orig.freq, startVolt: orig.volt, message: 'Starting…' });

    const tempLimit = Math.min(cfg.tempLimit, s.overheatTemp > 0 ? s.overheatTemp - 8 : cfg.tempLimit);
    const vrLimit = s.vrOverheatTemp > 0 ? s.vrOverheatTemp - 10 : 85;
    const preset = LAB_PRESETS[cfg.preset];
    let baseGh = 0;
    let bestJth = 0;
    let stopReason = '';

    try {
      for (let i = 0; i < plan.length && !this.cancel; i++) {
        const step = plan[i];
        if (i > 0) {
          this.set({ idx: i, step, phase: 'settle', phaseStart: Date.now(), phaseSec: preset.settle, message: `Applying ${step.freq} MHz / ${step.volt} mV…` });
          await this.applySetting(step.freq, step.volt);
        } else {
          this.set({ idx: 0, step, phase: 'settle', phaseStart: Date.now(), phaseSec: preset.settle, message: 'Measuring your current settings first…' });
        }
        const expectFactor = (cfg.mode === 'frequency' || cfg.mode === 'both' || cfg.mode === 'map') ? step.freq / orig.freq : 1;
        let r = await this.runStep(i, step, preset, baseGh, expectFactor, tempLimit, vrLimit);
        // The reported hashrate is noisy (about +/-5% over a few minutes). Before calling a step a
        // failure, measure it a second time and judge the two together.
        if (i > 0 && !this.cancel && (r.verdict === 'marginal' || r.verdict === 'lost-hash') && r.lossPct < 12) {
          this.set({ message: `Confirming ${step.freq} MHz / ${step.volt} mV with a second measurement…` });
          const r2 = await this.runStep(i, step, { settle: 20, measure: preset.measure }, baseGh, expectFactor, tempLimit, vrLimit);
          r = this.mergeResults(r, r2, baseGh * expectFactor);
        }
        if (i === 0) { baseGh = r.ths * 1000; bestJth = r.jth; }
        this.results$.next([...this.results$.value, r]);
        this.saveResults();
        const seg = step.seg;
        const skipSeg = () => { while (cfg.mode === 'map' && i + 1 < plan.length && plan[i + 1].seg === seg) { i++; } };
        if (r.verdict !== 'ok' && r.verdict !== 'baseline') {
          if (cfg.mode === 'map' && r.verdict !== 'hot' && r.verdict !== 'aborted') {
            skipSeg();   // this frequency has found its floor; go on to the next one
            continue;
          }
          stopReason = this.reasonText(r.verdict, step);
          break;
        }
        if (i > 0 && cfg.mode === 'map') {
          const prev = this.results$.value.filter(x => x.freq === step.freq && x !== r && (x.verdict === 'ok' || x.verdict === 'baseline'));
          const segBest = prev.length ? Math.min(...prev.map(x => x.jth)) : 0;
          if (segBest > 0 && r.jth > segBest * 1.03) { skipSeg(); continue; }
        } else if (i > 0 && bestJth > 0 && r.jth > bestJth * 1.03) {
          stopReason = `Stopped after ${step.freq} MHz / ${step.volt} mV: efficiency is getting worse, so the sweet spot has been passed.`;
          break;
        }
        if (r.jth > 0 && (bestJth === 0 || r.jth < bestJth)) { bestJth = r.jth; }
      }
    } catch (e: any) {
      stopReason = 'Lost contact with the miner or a setting change failed. ' + (e?.message || '');
    }

    this.set({ phase: 'restoring', message: 'Putting your original settings back…' });
    const ok = await this.restorePending();
    this.running = false;
    if (!ok) {
      this.set({ phase: 'error', message: `Could not restore automatically. Set ${orig.freq} MHz / ${orig.volt} mV in Settings, or press Restore below.` });
    } else if (this.cancel) {
      this.set({ phase: 'stopped', message: 'Stopped. Your original settings are back.' });
    } else if (stopReason) {
      this.set({ phase: 'stopped', message: `${stopReason} Original settings restored.` });
    } else {
      this.set({ phase: 'done', message: 'Sweep finished. Original settings restored; apply the best result below if you want it.' });
      const good = this.results$.value.filter(r => (r.verdict === 'ok' || r.verdict === 'baseline') && r.ths > 0 && r.rejPct <= 1 && r.lossPct <= 2);
      if (good.length) {
        const b = good.reduce((a, c) => c.jth < a.jth ? c : a);
        void this.tellDiscord(`Lab sweep finished. Best J/TH: ${b.freq} MHz / ${b.volt} mV, ${b.ths.toFixed(2)} TH/s, ${b.watts.toFixed(0)} W, ${b.jth.toFixed(1)} J/TH. Your settings are back.`);
      } else { void this.tellDiscord('Lab sweep finished. No setting held up better than yours. Your settings are back.'); }
    }
  }

  private reasonText(v: LabVerdict, s: { freq: number; volt: number }): string {
    const at = `${s.freq} MHz / ${s.volt} mV`;
    switch (v) {
      case 'hot': return `Stopped at ${at}: temperature limit reached.`;
      case 'lost-hash': return `Stopped at ${at}: hashrate dropped clearly, so this is below the stable limit.`;
      case 'marginal': return `Stopped at ${at}: hashrate started to fall (confirmed by a second measurement). The step before it is your lowest safe setting. A longer test length can confirm.`;
      case 'rejects': return `Stopped at ${at}: too many rejected shares.`;
      default: return `Stopped at ${at}.`;
    }
  }

  /** Combine two measurements of the same setting (equal weight) and judge them together. */
  private mergeResults(a: LabResult, b: LabResult, expectGh: number): LabResult {
    const shares = a.shares + b.shares;
    const rejPct = shares > 0 ? (a.rejPct * a.shares + b.rejPct * b.shares) / shares : 0;
    const ths = (a.ths + b.ths) / 2;
    const watts = (a.watts + b.watts) / 2;
    const lossPct = expectGh > 0 ? Math.max(0, (1 - (ths * 1000) / expectGh) * 100) : 0;
    const hws = [a.hwErrPct, b.hwErrPct].filter((x): x is number => x !== undefined);
    const hwErrPct = hws.length ? hws.reduce((x, y) => x + y, 0) / hws.length : undefined;
    const wcs = [a.worstChipPct, b.worstChipPct].filter((x): x is number => x !== undefined);
    const worstChipPct = wcs.length ? wcs.reduce((x, y) => x + y, 0) / wcs.length : undefined;
    let verdict: LabVerdict = 'ok';
    const bad = [a.verdict, b.verdict].find(v => v === 'hot' || v === 'rejects' || v === 'aborted');
    if (bad) { verdict = bad; }
    else if (lossPct > 8) { verdict = 'lost-hash'; }
    else if (lossPct > 3 || this.hwTooHigh(hwErrPct)) { verdict = 'marginal'; }
    else if (shares >= 25 && rejPct > 2.5) { verdict = 'rejects'; }
    return {
      ts: b.ts, freq: a.freq, volt: a.volt, watts, ths, jth: ths > 0 ? watts / ths : 0,
      asicTemp: Math.max(a.asicTemp, b.asicTemp), vrTemp: Math.max(a.vrTemp, b.vrTemp),
      shares, rejPct, lossPct, hwErrPct, worstChipPct, verdict,
    };
  }

  private baseHw: number | undefined;

  private async runStep(
    idx: number, step: { freq: number; volt: number }, preset: { settle: number; measure: number },
    baseGh: number, factor: number, tempLimit: number, vrLimit: number,
  ): Promise<LabResult> {
    const t0 = Date.now();
    const settleEnd = t0 + preset.settle * 1000;
    const end = settleEnd + preset.measure * 1000;
    const expectGh = baseGh * factor;
    let measuring = false;
    let acc0 = 0, rej0 = 0, accN = 0, rejN = 0;
    const w: number[] = [], g: number[] = [], t: number[] = [], vr: number[] = [], hw: number[] = [], wc: number[] = [];
    let fails = 0;
    let verdict: LabVerdict = idx === 0 ? 'baseline' : 'ok';

    while (Date.now() < end && !this.cancel) {
      await this.sleep(4000);
      let d: IDashboardV2;
      try {
        d = await firstValueFrom(this.system.getDashboardV2WithSpan());
        fails = 0;
      } catch {
        if (++fails >= 5) { throw new Error('No answer from the miner.'); }
        continue;
      }
      const now = Date.now();
      const gh = Number(d.performance.hashRate1m) || 0;
      const watts = Number(d.power.watts) || 0;
      const asic = Number(d.thermal.asicTemp) || 0;
      const vrT = Number(d.thermal.vrTemp) || 0;
      accN = d.performance.sharesAccepted; rejN = d.performance.sharesRejected;
      const hwNow = hwErrPctOf(d);
      const wcNow = worstChipPctOf(d);
      this.set({ live: { watts, ths: gh / 1000, temp: asic, vr: vrT } });

      if (d.system.shutdown || d.system.boardError > 0) { verdict = 'aborted'; break; }
      if (asic >= tempLimit || vrT >= vrLimit) { verdict = 'hot'; break; }
      if (!measuring && now >= settleEnd) {
        measuring = true; acc0 = accN; rej0 = rejN;
        this.set({ phase: 'measure', phaseStart: now, phaseSec: preset.measure, message: `Measuring ${step.freq} MHz / ${step.volt} mV…` });
      }
      if (measuring) { w.push(watts); g.push(gh); t.push(asic); vr.push(vrT); if (hwNow !== undefined) { hw.push(hwNow); } if (wcNow !== undefined) { wc.push(wcNow); } }
      // early exits for a clearly failing step
      if (idx > 0 && expectGh > 0 && now - t0 > 90000 && gh < expectGh * 0.85) { verdict = 'lost-hash'; if (!measuring) { w.push(watts); g.push(gh); t.push(asic); vr.push(vrT); } break; }
      const sh = (accN - acc0) + (rejN - rej0);
      if (measuring && sh >= 40 && (rejN - rej0) / sh > 0.06) { verdict = 'rejects'; break; }
    }

    const avg = (a: number[]) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
    const shares = (accN - acc0) + (rejN - rej0);
    const rejPct = shares > 0 ? ((rejN - rej0) / shares) * 100 : 0;
    const ths = avg(g) / 1000;
    const watts = avg(w);
    const lossPct = expectGh > 0 ? Math.max(0, (1 - avg(g) / expectGh) * 100) : 0;
    const hwErrPct = hw.length ? avg(hw) : undefined;
    const worstChipPct = wc.length ? avg(wc) : undefined;
    const gm = avg(g);
    const cvPct = g.length >= 8 && gm > 0 ? Math.sqrt(avg(g.map(x => (x - gm) * (x - gm)))) / gm * 100 : undefined;
    if (idx === 0) { this.baseHw = hwErrPct; }
    if (verdict === 'ok' || verdict === 'baseline') {
      if (idx > 0 && lossPct > 8) { verdict = 'lost-hash'; }
      else if (idx > 0 && this.hwTooHigh(hwErrPct)) { verdict = 'marginal'; }
      else if (idx > 0 && lossPct > 3) { verdict = 'marginal'; }
      else if (shares >= 25 && rejPct > 2.5) { verdict = 'rejects'; }
      else if (!g.length) { verdict = 'aborted'; }
    }
    return {
      ts: Date.now(), freq: step.freq, volt: step.volt, watts, ths,
      jth: ths > 0 ? watts / ths : 0,
      asicTemp: Math.max(0, ...t), vrTemp: Math.max(0, ...vr),
      shares, rejPct, lossPct, hwErrPct, worstChipPct, cvPct, verdict,
    };
  }

  /** The ASIC is making clearly more hardware errors than at the starting setting. */
  private hwTooHigh(v: number | undefined): boolean {
    return v !== undefined && this.baseHw !== undefined && v > this.baseHw * 2 + 1.0;
  }
}

/** Refuses plans that could raise anything above the miner's own values. */
class LabServiceGuard {
  static assert(cfg: LabConfig): void {
    if (cfg.stepMv < 5 || cfg.stepMhz < 5) { throw new Error('Step too small'); }
  }
}
