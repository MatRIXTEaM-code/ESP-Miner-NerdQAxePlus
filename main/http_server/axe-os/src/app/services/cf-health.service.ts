import { pollingPaused } from '../utils/visibility';
import { CfHistoryService } from './cf-history.service';
import { Injectable, NgZone } from '@angular/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { CfPrefsService } from './cf-prefs.service';
import { fmtDiff } from '../utils/format-diff';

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

  /** Plain-language problems found in the dashboard data the UI already polls (no extra requests). */
  public readonly problems$ = new BehaviorSubject<string[]>([]);
  private fanSeen = new Set<number>();
  /** 0-100 overall health and the plain-language reasons it is below 100. */
  public readonly score$ = new BehaviorSubject<{ score: number; why: string[] }>({ score: 100, why: [] });
  private maintenance = '';
  private chipNote = '';
  private lastD: any = null;
  /** Active pool round-trip time in ms, one sample about every 30 s, newest last (kept while the page is open). */
  public pingHist: number[] = [];
  public pingLoss = 0;
  private lastPingAt = 0;
  private tz = '';
  public setTimezone(tz: string): void { this.tz = tz || ''; if (this.lastD) { this.checkProblems(this.lastD); } }

  /** Timezone of the miner against this browser's standard (non-summer) offset. Returns a message or ''. */
  private timezoneNote(): string {
    const m = /^<?[A-Za-z0-9+-]{3,}>?([+-]?\d{1,2})(?::(\d{2}))?/.exec(this.tz);
    if (!m) { return ''; }
    const h = parseInt(m[1], 10), mm = m[2] ? parseInt(m[2], 10) : 0;
    const devStd = -(Math.abs(h) * 60 + mm) * (m[1].startsWith('-') ? -1 : 1);
    const y = new Date().getFullYear();
    const brStd = Math.min(-new Date(y, 0, 1).getTimezoneOffset(), -new Date(y, 6, 1).getTimezoneOffset());
    if (devStd === brStd) { return ''; }
    const diff = (devStd - brStd) / 60;
    return `The miner's timezone (${this.tz.split(',')[0]}) is ${Math.abs(diff)} h ${diff > 0 ? 'ahead of' : 'behind'} this browser's. Schedules, quiet hours and the daily log follow the miner's clock. Change it in Settings if that is not what you want.`;
  }

  public timezoneOk(): boolean { return this.tz !== '' && this.timezoneNote() === ''; }
  public backupFresh(): boolean { return this.backupNote() === ''; }

  private backupNote(): string {
    let t = 0;
    try { t = Number(localStorage.getItem('cfLastBackup')) || 0; } catch { /* ignore */ }
    if (!t) { return 'No settings backup has been downloaded from this browser yet. Settings has a Download backup button.'; }
    const days = Math.floor((Date.now() - t) / 86400000);
    return days >= 30 ? `The last settings backup from this browser is ${days} days old.` : '';
  }
  private lowSince = 0;

  private lastOk = Date.now();
  private lastFail = 0;
  private readonly tabId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  private peers = new Map<string, number>();
  private bc?: BroadcastChannel;
  private started = false;

  /** Fires when the miner's all-time best share improves (never on the first poll after the page opens). */
  public readonly best$ = new Subject<{ value: number; at: number }>();
  private lastBest = -1;
  private lastStallNote = 0;

  constructor(private zone: NgZone, private prefs: CfPrefsService, private hist: CfHistoryService) {
    try {
      if (localStorage.getItem('cfNotify') === '1') {
        this.notifyOn$.next(true);
        this.notifyKind$.next(this.canDesktop() && Notification.permission === 'granted' ? 'desktop' : 'tab');
      }
    } catch { /* ignore */ }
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
      try {
        const g = Number(d?.performance?.hashRate) || 0, tt = Number(d?.thermal?.asicTemp) || 0;
        if (g > 0) { document.title = `${(g / 1000).toFixed(2)} TH/s \u00B7 ${tt.toFixed(0)}\u00B0C \u00B7 Nerd* Dashboard`; }
      } catch { /* ignore */ }
      this.hist.record(d);
      this.checkDrift(d);
      this.checkStall(d);
      this.checkFrozen(d);
      this.checkBest(d);
      this.lastD = d;
      this.checkProblems(d);
    } catch { /* ignore */ }
  }

  private checkProblems(d: any): void {
    const out: string[] = [];
    const up = Number(d?.system?.uptime) || 0;
    const now = Date.now();
    if (d?.system?.shutdown) { out.push('The miner has shut itself down. Check the System page for the reason.'); }
    if (up > 90) {
      const act = (d?.stratum?.pools || []).filter((p: any) => p && p.active !== false);
      const sel = (d?.stratum?.pools || []).find((p: any) => p?.active) || act[0];
      if (sel && sel.connected === false) { out.push(`Not connected to the pool (${sel.host}). Check the pool address and your internet.`); }
      const rej = Number(d?.performance?.sharesRejected) || 0, acc = Number(d?.performance?.sharesAccepted) || 0;
      if (acc + rej >= 50 && rej / (acc + rej) > 0.03) { out.push(`${(rej / (acc + rej) * 100).toFixed(1)}% of shares are being rejected.`); }
      const exp = (Number(d?.performance?.frequency) || 0) * ((Number(d?.performance?.smallCoreCount) || 0) * (Number(d?.performance?.asicCount) || 0)) / 1000;
      const h10 = Number(d?.performance?.hashRate10m) || 0;
      if (exp > 0 && up > 900 && h10 < exp * 0.75) {
        if (!this.lowSince) { this.lowSince = now; }
        if (now - this.lowSince > 600000) { out.push(`Hashrate is ${(h10 / exp * 100).toFixed(0)}% of what these settings should give.`); }
      } else { this.lowSince = 0; }
    }
    const at = Number(d?.thermal?.asicTemp) || 0, vr = Number(d?.thermal?.vrTemp) || 0;
    if (at >= 70) { out.push(`ASIC is hot: ${at.toFixed(0)} °C.`); }
    if (vr >= 75) { out.push(`Voltage regulator is hot: ${vr.toFixed(0)} °C.`); }
    (d?.thermal?.fans || []).forEach((f: any, i: number) => {
      const rpm = Number(f?.rpm) || 0;
      if (rpm > 0) { this.fanSeen.add(i); }
      else if (this.fanSeen.has(i) && (Number(f?.speed) || 0) > 20) { out.push(`Fan ${i + 1} has stopped turning.`); }
    });
    const sel0 = (d?.stratum?.pools || []).find((p: any) => p?.active) || (d?.stratum?.pools || [])[0];
    if (sel0 && Date.now() - this.lastPingAt > 30000) {
      this.lastPingAt = Date.now();
      this.pingLoss = Number(sel0.pingLoss) || 0;
      this.pingHist.push(sel0.connected ? Number(sel0.pingRtt) || 0 : 0);
      if (this.pingHist.length > 120) { this.pingHist.shift(); }
    }
    const rssi = Number(d?.system?.wifiRssi) || 0;
    if (up > 120 && rssi < 0 && rssi <= -78) { out.push(`Weak Wi-Fi signal (${rssi} dBm). Dropped connections and slow shares are likely: move the miner or the router, or use Ethernet.`); }
    const found = Number(d?.performance?.chipsDetected) || 0, want = Number(d?.performance?.asicCount) || 0;
    if (found > 0 && want > 0 && found < want) {
      out.push(`Only ${found} of ${want} ASIC chips answered at start-up. Re-seat the heatsink and check the board, then restart.`);
    }
    // one chip far worse than its siblings: seating, paste or local cooling, not the settings
    this.chipNote = '';
    const chips: { hashRate: number; errorHashRate: number }[] = d?.performance?.chips || [];
    if (up > 600 && chips.length >= 3) {
      const pct = chips.map(c => { const t = (Number(c.hashRate) || 0) + (Number(c.errorHashRate) || 0); return t > 0 ? (Number(c.errorHashRate) || 0) / t * 100 : 0; });
      let worst = 0; pct.forEach((v, i) => { if (v > pct[worst]) { worst = i; } });
      const others = pct.filter((_, i) => i !== worst).sort((a, b) => a - b);
      const med = others[Math.floor(others.length / 2)];
      if (pct[worst] >= 1.5 && pct[worst] > Math.max(0.3, med) * 3) {
        this.chipNote = `Chip #${worst + 1} has ${pct[worst].toFixed(1)}% hardware errors, the others about ${med.toFixed(1)}%. Re-seat its heatsink or re-paste it.`;
        out.push(this.chipNote);
      }
    }
    // one chip hashing well below the others
    {
      const hr = chips.map(c => Number(c.hashRate) || 0);
      if (up > 900 && hr.length >= 2) {
        hr.forEach((v, i) => {
          const o = hr.filter((_, j) => j !== i); const avg = o.reduce((a, b) => a + b, 0) / o.length;
          if (avg > 50 && v < avg * 0.85) { out.push(`Chip #${i + 1} is hashing ${Math.round((1 - v / avg) * 100)}% below the others. Check its heatsink contact and paste.`); }
        });
      }
    }
    if (this.frozenNote) { out.push(this.frozenNote); }
    if (this.maintenance) { out.push(this.maintenance); }
    const tzn = this.timezoneNote(); if (tzn) { out.push(tzn); }
    const bkn = this.backupNote(); if (bkn) { out.push(bkn); }
    this.updateScore(d, out, up);
    const prev = this.problems$.value;
    if (out.length !== prev.length || out.some((x, i) => x !== prev[i])) { this.zone.run(() => this.problems$.next(out)); }
  }

  /** Health score: starts at 100, each finding takes points off and says why. */
  private updateScore(d: any, problems: string[], up: number): void {
    let sc = 100; const why: string[] = [];
    const sub = (n: number, t: string) => { sc -= n; why.push(`-${n} ${t}`); };
    if (d?.system?.shutdown) { this.zone.run(() => this.score$.next({ score: 0, why: ['Miner is shut down'] })); return; }
    if (d?.system?.safeMode) { sub(15, 'running in safe mode after repeated crashes'); }
    const pools = d?.stratum?.pools || [];
    const sel = pools.find((p: any) => p?.active) || pools[0];
    if (up > 90 && sel && sel.connected === false) { sub(30, 'pool not connected'); }
    const rej = Number(d?.performance?.sharesRejected) || 0, acc = Number(d?.performance?.sharesAccepted) || 0;
    if (acc + rej >= 50) { const r = rej / (acc + rej) * 100; if (r > 1) { sub(Math.min(20, Math.round(r * 4)), `${r.toFixed(1)}% of shares rejected`); } }
    const chips: { hashRate: number; errorHashRate: number }[] = d?.performance?.chips || [];
    let e = 0, t = 0; chips.forEach(c => { e += Number(c.errorHashRate) || 0; t += (Number(c.hashRate) || 0) + (Number(c.errorHashRate) || 0); });
    if (t > 0 && up > 600) { const pct = e / t * 100; if (pct > 3) { sub(25, `${pct.toFixed(1)}% hardware errors`); } else if (pct > 1) { sub(10, `${pct.toFixed(1)}% hardware errors`); } }
    const at = Number(d?.thermal?.asicTemp) || 0;
    if (at >= 70) { sub(25, `ASIC at ${at.toFixed(0)} °C`); } else if (at >= 65) { sub(10, `ASIC at ${at.toFixed(0)} °C`); }
    if (this.lowSince && Date.now() - this.lowSince > 600000) { sub(15, 'hashrate well below what the settings should give'); }
    if (problems.some(x => /Fan \d+ has stopped/.test(x))) { sub(20, 'a fan has stopped'); }
    if (this.chipNote) { sub(8, 'one chip is an outlier'); }
    if (this.maintenance) { sub(10, 'maintenance looks due'); }
    sc = Math.max(0, Math.min(100, sc));
    const prev = this.score$.value;
    if (prev.score !== sc || prev.why.join('|') !== why.join('|')) { this.zone.run(() => this.score$.next({ score: sc, why })); }
  }

  /** Called with the miner's daily log. Flags slow decline at similar settings (dust, drying paste, tiring fan). */
  public setDaily(days: { d: number; hr: number; jth: number; w: number; t: number; n: number; today?: boolean }[]): void {
    this.maintenance = '';
    const full = (days || []).filter(x => x && !x.today && x.n >= 30);
    if (full.length >= 12) {
      const avg = (a: typeof full, k: 'jth' | 'hr' | 'w' | 't') => a.reduce((s, x) => s + (Number(x[k]) || 0), 0) / a.length;
      const recent = full.slice(-3), base = full.slice(-17, -8);
      if (base.length >= 5) {
        const sameW = Math.abs(avg(recent, 'w') / (avg(base, 'w') || 1) - 1) < 0.08;
        const sameH = Math.abs(avg(recent, 'hr') / (avg(base, 'hr') || 1) - 1) < 0.08;
        const jthUp = (avg(recent, 'jth') / (avg(base, 'jth') || 1) - 1) * 100;
        const tUp = avg(recent, 't') - avg(base, 't');
        if (sameW && sameH && (jthUp >= 4 || tUp >= 4)) {
          this.maintenance = `Over the last two weeks the miner got ${jthUp >= 4 ? jthUp.toFixed(0) + '% less efficient' : tUp.toFixed(0) + ' °C hotter'} at similar settings. Dust or dry paste is likely: clean the heatsink and fans.`;
        }
      }
    }
    if (this.lastD) { this.checkProblems(this.lastD); }
  }

  private checkBest(d: any): void {
    const b = Number(d?.performance?.bestDiff);
    if (!Number.isFinite(b) || b <= 0) { return; }
    if (this.lastBest < 0) { this.lastBest = b; return; }
    if (b <= this.lastBest) { return; }
    this.lastBest = b;
    const p = this.prefs.value;
    this.zone.run(() => this.best$.next({ value: b, at: Date.now() }));
    if (p.sound) { this.chime(); }
    if (this.notifyOn$.value && p.notifyBest) {
      this.popup('New best share', `${fmtDiff(b)} difficulty: your highest yet.`);
    }
  }

  private chime(): void {
    try {
      const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!Ctx) { return; }
      const ctx = new Ctx();
      [660, 880, 1175].forEach((f, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = f; o.type = 'sine';
        g.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.12);
        g.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + i * 0.12 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.12 + 0.3);
        o.connect(g); g.connect(ctx.destination);
        o.start(ctx.currentTime + i * 0.12); o.stop(ctx.currentTime + i * 0.12 + 0.32);
      });
      setTimeout(() => { try { ctx.close(); } catch { /* ignore */ } }, 1500);
    } catch { /* ignore */ }
  }

  private frozenNote = '';
  private frozenVal = -1;
  private frozenSince = 0;
  /** Frozen reading: the live hashrate has been exactly the same, to the last digit, for 5+ minutes while power is drawn. */
  private checkFrozen(d: any): void {
    const h = Number(d?.performance?.hashRate), watts = Number(d?.power?.watts) || 0, now = Date.now();
    if (!Number.isFinite(h) || h <= 0 || watts < 20 || h !== this.frozenVal) {
      this.frozenVal = Number.isFinite(h) ? h : -1; this.frozenSince = now; this.frozenNote = ''; return;
    }
    const min = Math.floor((now - this.frozenSince) / 60000);
    this.frozenNote = min >= 5 ? `The hashrate reading has not changed for ${min} minutes. The miner may be frozen. Restart it if this stays.` : '';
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
    if (out !== this.stall$.value) {
      this.stall$.next(out);
      if (out > 0 && this.notifyOn$.value && this.prefs.value.notifyProblems && now - this.lastStallNote > 3600000) {
        this.lastStallNote = now;
        this.popup('NerdQAxe++', `No share accepted for ${out} minutes.`);
      }
    }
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

  /** How alerts reach you: a desktop pop-up, a flashing tab title (plain http pages cannot show pop-ups), or not at all. */
  public readonly notifyKind$ = new BehaviorSubject<'desktop' | 'tab' | 'off'>('off');
  public readonly notifyHint$ = new BehaviorSubject<string>('');
  private canDesktop(): boolean { return 'Notification' in window && window.isSecureContext === true; }

  public toggleNotify(): void {
    if (this.notifyOn$.value) { this.setNotify(false); this.notifyKind$.next('off'); this.notifyHint$.next(''); return; }
    if (!this.canDesktop()) {
      this.notifyKind$.next('tab');
      this.notifyHint$.next('Alerts are on. This page is served over plain http, and browsers do not allow desktop pop-ups there. While this tab is in the background, its title will flash instead. Keep the tab open.');
      this.setNotify(true);
      return;
    }
    Notification.requestPermission().then(p => this.zone.run(() => {
      const ok = p === 'granted';
      this.notifyKind$.next(ok ? 'desktop' : 'tab');
      this.notifyHint$.next(ok ? '' : 'The browser did not allow pop-ups for this page, so alerts will flash the tab title instead. You can allow notifications for this site in the browser settings and try again.');
      this.setNotify(true);
    }));
  }

  /** Desktop pop-up when allowed, and always a flashing tab title while the tab is in the background. */
  private popup(title: string, body: string): void {
    if (this.notifyKind$.value === 'desktop') { try { new Notification(title, { body }); } catch { /* ignore */ } }
    if (document.visibilityState === 'visible') { return; }
    const orig = document.title;
    let on = false;
    const iv = window.setInterval(() => { on = !on; document.title = on ? `\u26A0 ${body}` : orig; }, 1000);
    const stop = () => { if (document.visibilityState === 'visible') { window.clearInterval(iv); document.title = orig; document.removeEventListener('visibilitychange', stop); } };
    document.addEventListener('visibilitychange', stop);
  }

  private setNotify(v: boolean): void {
    this.notifyOn$.next(v);
    try { localStorage.setItem('cfNotify', v ? '1' : '0'); } catch { /* ignore */ }
  }

  private tick(): void {
    if (pollingPaused()) { return; } // hidden tab, polling is paused: nothing to judge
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
          this.popup('NerdQAxe++', 'The miner stopped responding.');
        }
      }
      if (this.otherTabs$.value !== this.peers.size) { this.otherTabs$.next(this.peers.size); }
    });
  }
}
