import { Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { TranslateService } from '@ngx-translate/core';
import { SystemService } from './system.service';
import { CfHealthService } from './cf-health.service';
import { LabResult } from './cf-lab.service';

/**
 * Builds a plain-text diagnostics report for bug reports and support.
 * Secrets (passwords, keys, tokens) are removed and wallet addresses are shortened.
 */
@Injectable({ providedIn: 'root' })
export class CfDiagService {
  constructor(private system: SystemService, private health: CfHealthService, private translate: TranslateService) {}

  private tr(k: any): string { const s = String(k ?? ''); const t = this.translate.instant(s); return t || s; }

  private static readonly SECRET = /pass|pwd|secret|token|key|totp|otp(?!$)/i;

  private mask(v: string): string {
    return v && v.length > 14 ? `${v.slice(0, 6)}…${v.slice(-4)}` : v;
  }

  /** Copy of the settings with secrets dropped and pool users shortened. */
  private clean(o: any, key = ''): any {
    if (Array.isArray(o)) { return o.map(x => this.clean(x, key)); }
    if (o && typeof o === 'object') {
      const r: any = {};
      for (const k of Object.keys(o)) {
        if (CfDiagService.SECRET.test(k) && k !== 'otp') { continue; }
        r[k] = this.clean(o[k], k);
      }
      return r;
    }
    if (typeof o === 'string' && /^(user|stratumUser|fallbackStratumUser)$/.test(key)) { return this.mask(o); }
    return o;
  }

  private f(n: any, d = 1): string { const v = Number(n); return isFinite(v) ? v.toFixed(d) : '-'; }
  private up(s: number): string {
    s = Number(s) || 0; const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return `${d}d ${h}h ${m}m`;
  }

  public async build(webVersion: string): Promise<string> {
    const [sys, dash, set]: any[] = await Promise.all([
      firstValueFrom(this.system.getSystemV2()).catch(() => null),
      firstValueFrom(this.system.getDashboardV2WithSpan()).catch(() => null),
      firstValueFrom(this.system.getSettingsV2()).catch(() => null),
    ]);
    const L: string[] = [];
    const flags: string[] = [];
    const H = (t: string) => { L.push('', `== ${t} ==`); };

    L.push('NerdQAxe++ DIAGNOSTICS REPORT', `Generated: ${new Date().toString()}`);
    L.push(`Browser: ${navigator.userAgent}`);

    H('Device');
    if (sys) {
      L.push(`Model: ${sys.deviceModel}   ASIC: ${sys.asicModel}`);
      L.push(`Firmware: ${sys.version}   Web UI: ${webVersion}${sys.version && webVersion && sys.version !== webVersion ? '   (MISMATCH)' : ''}`);
      L.push(`Uptime: ${this.up(sys.uptimeSeconds)}   Last reset: ${this.tr(sys.lastResetReason)}`);
      const d = sys.diag;
      if (d) {
        L.push(`Boots: ${d.boots}`);
        L.push(`Internal heap: min free ${d.minFreeHeapInt} B, largest block ${d.largestBlockInt} B; current free ${sys.memory?.freeHeapInt} B`);
        L.push(`PSRAM: min free ${d.minFreeHeapPsram} B, largest block ${d.largestBlockPsram} B`);
        if (d.nvsTotal) { L.push(`Settings storage: ${d.nvsFree} of ${d.nvsTotal} entries free   Daily log saving to flash: ${d.dailyLogSaved === 1 ? 'yes' : d.dailyLogSaved === -1 ? 'NO (storage nearly full or write failed)' : 'not yet tried'}`); }
        if (d.nvsTotal && (d.nvsFree ?? 999) < 250) { flags.push('Settings storage is nearly full: the daily log and events are kept in memory only and are lost at a restart.'); }
        L.push(`Web server: sockets ${d.httpSockets} (peak ${d.httpSocketsPeak}), file errors ${d.httpFileErrors}`);
        if (d.resetHistory?.length) {
          L.push('Reset history (newest first):');
          d.resetHistory.forEach((r: any) => L.push(`  - ${r.reason}${r.cause ? ' (' + r.cause + ')' : ''} after ${this.up(r.uptimeSeconds)}`));
        }
        if (d.minFreeHeapInt > 0 && d.minFreeHeapInt < 20000) { flags.push('Internal memory dipped below 20 KB since boot.'); }
        if (d.httpFileErrors > 0) { flags.push(`Web server reported ${d.httpFileErrors} file error(s); this matches the upstream #670 symptom.`); }
        if (d.httpSocketsPeak >= 7) { flags.push('Web server sockets peaked high (several tabs open?).'); }
      }
      if (/panic|wdt|brownout|abort/i.test(String(sys.lastResetReason))) { flags.push(`Last reset looks like a fault: ${sys.lastResetReason}.`); }
      if (sys.version && webVersion && sys.version !== webVersion) { flags.push('Firmware and web UI versions differ; flash both from the same build.'); }
      L.push('', 'Network:', `  SSID ${sys.network?.ssid}  IP ${sys.network?.ipAddr}  RSSI ${sys.network?.wifiRSSI} dBm  status ${sys.network?.wifiStatus}`);
      if (sys.network?.wifiRSSI < -75) { flags.push('Weak WiFi signal (below -75 dBm).'); }
    } else { L.push('(system information unavailable)'); }

    H('Mining');
    if (dash) {
      const p = dash.performance, w = dash.power, t = dash.thermal;
      const ths = (Number(p.hashRate1m) || 0) / 1000;
      L.push(`Frequency ${p.frequency} MHz   Core voltage set ${set?.coreVoltage ?? '-'} mV, actual ${this.f(w.coreVoltageActual * 1000, 0)} mV`);
      L.push(`Hashrate 1m ${this.f(ths, 2)} TH/s   10m ${this.f(p.hashRate10m / 1000, 2)}   1h ${this.f(p.hashRate1h / 1000, 2)}   1d ${this.f(p.hashRate1d / 1000, 2)}`);
      L.push(`Power ${this.f(w.watts)} W (board)   Input ${this.f(w.voltage, 2)} V   ${this.f(w.currentA, 2)} A   Efficiency ${ths > 0 ? this.f(w.watts / ths, 2) : '-'} J/TH`);
      L.push(`ASIC ${this.f(t.asicTemp)} °C   VR ${this.f(t.vrTemp)} °C   Fans ${t.fans?.map((x: any) => `${x.speed}% / ${x.rpm} rpm`).join(', ')}   Overheat limit ${dash.system.overheatTemp} °C`);
      const acc = p.sharesAccepted, rej = p.sharesRejected, rp = acc + rej > 0 ? (rej / (acc + rej)) * 100 : 0;
      L.push(`Shares accepted ${acc}  rejected ${rej} (${this.f(rp, 2)}%)   Best diff ${p.bestDiff}   Session best ${p.bestSessionDiff}`);
      if (p.chips?.length) {
        L.push(`ASIC hardware errors: ${p.chips.map((c: any, n: number) => { const t = (Number(c.hashRate) || 0) + (Number(c.errorHashRate) || 0); return `#${n + 1} ${t > 0 ? this.f((Number(c.errorHashRate) || 0) / t * 100, 2) : '-'}%`; }).join('   ')}`);
      }
      const ct: number[] = (t.asicTemps || []).map((x: any) => Number(x) || 0);
      if (ct.some(x => x > 0)) {
        L.push(`ASIC temps per chip: ${ct.map((x, n) => `#${n + 1} ${this.f(x, 1)} °C`).join('   ')}`);
        const hi = Math.max(...ct), lo = Math.min(...ct.filter(x => x > 0));
        if (ct.length > 1 && hi - lo > 8) { flags.push(`Chip temperatures differ by ${this.f(hi - lo, 1)} °C. A cooler chip next to a hot one can mean uneven paste or heatsink contact.`); }
      }
      if (rp > 1) { flags.push(`Reject rate ${this.f(rp, 2)}% is above 1%.`); }
      if (t.asicTemp > 65) { flags.push(`ASIC temperature ${this.f(t.asicTemp)} °C is high.`); }
      if (dash.system.boardError > 0) { flags.push(`Board error code ${dash.system.boardError}.`); }
      if (dash.system.shutdown) { flags.push('Miner reports it is shut down.'); }
      L.push('', 'Pools:');
      (dash.stratum?.pools || []).forEach((pl: any, i: number) => {
        L.push(`  #${i + 1}${pl.active ? ' (active)' : ''} ${pl.host}:${pl.port}  ${pl.connected ? 'connected' : (pl.active ? 'DISCONNECTED' : 'not connected (standby)')}  ${pl.encrypted ? 'TLS' : 'plain'}  ping ${this.f(pl.pingRtt, 0)} ms loss ${pl.pingLoss}%  accepted ${pl.accepted ?? '-'} rejected ${pl.rejected ?? '-'}`);
        (pl.rejectReasons || []).forEach((r: any) => L.push(`      reject: ${r.reason} x${r.count}`));
        if (!pl.connected && pl.active) { flags.push(`Active pool ${pl.host} is not connected.`); }
      });
    } else { L.push('(dashboard unavailable)'); }

    H('Settings (secrets removed, wallet addresses shortened)');
    L.push(set ? JSON.stringify(this.clean(set), null, 2) : '(settings unavailable)');

    let lab: LabResult[] = [];
    try { lab = JSON.parse(localStorage.getItem('cfLabResults') || '[]').slice(-20); } catch { /* ignore */ }
    if (lab.length) {
      H('Efficiency Lab (last 20 measurements)');
      lab.forEach(r => L.push(`${new Date(r.ts).toLocaleString()}  ${r.freq} MHz / ${r.volt} mV  ${this.f(r.watts)} W  ${this.f(r.ths, 2)} TH/s  ${this.f(r.jth, 2)} J/TH  ${this.f(r.asicTemp, 0)} °C  rejects ${this.f(r.rejPct)}%  hw-errors ${r.hwErrPct === undefined ? '-' : this.f(r.hwErrPct)}%  ${r.verdict}`));
    }

    H('Browser link');
    L.push(`State ${this.health.state$.value}, last answer ${this.health.ageSec$.value}s ago, other open tabs ${this.health.otherTabs$.value}`);
    if (this.health.otherTabs$.value > 0) { flags.push('Other tabs of this UI are open; several tabs can freeze the web server.'); }

    L.splice(3, 0, '', '== Findings ==', ...(flags.length ? flags.map(x => `- ${x}`) : ['- Nothing unusual found.']));
    return L.join('\n') + '\n';
  }
}
