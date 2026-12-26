/** Settings change history, kept in this browser only (last 60 entries). Secrets are never recorded. */
export interface CfChange { t: number; what: string; from: string; to: string; }

const KEY = 'cfChangeLog';
const MAX = 60;

/** Fields that are worth showing, with a plain label. Passwords, users and keys are left out on purpose. */
export const TRACKED: Record<string, string> = {
  frequency: 'ASIC frequency (MHz)',
  coreVoltage: 'Core voltage (mV)',
  hostname: 'Hostname',
  stratumURL: 'Pool 1 address', stratumPort: 'Pool 1 port', stratumTLS: 'Pool 1 TLS',
  fallbackStratumURL: 'Pool 2 address', fallbackStratumPort: 'Pool 2 port', fallbackStratumTLS: 'Pool 2 TLS',
  poolMode: 'Pool mode', poolBalance: 'Pool balance',
  coinbaseVerifyMode: 'Pool 1 payout check', fallbackCoinbaseVerifyMode: 'Pool 2 payout check',
  autofanspeed: 'Fan 1 mode', manualFanSpeed: 'Fan 1 manual speed (%)', pidTargetTemp: 'Fan 1 target temperature (°C)',
  fan1Mode: 'Fan 2 mode', fan1ManualSpeed: 'Fan 2 manual speed (%)', fan1PidTargetTemp: 'Fan 2 target temperature (°C)',
  vrFrequency: 'VR frequency', jobInterval: 'Job interval (ms)', stratumDifficulty: 'Pool difficulty',
  timezone: 'Timezone', ssid: 'Wi-Fi network', ssid2: 'Backup Wi-Fi network',
  poolWatchdog: 'Pool watchdog', thermalStep: 'Thermal step-down', revertGuard: 'Revert guard', otpEnabled: 'One-time-code login',
  schedEnabled: 'Mining schedule', schedStart: 'Schedule start', schedEnd: 'Schedule end',
  flipScreen: 'Flip screen', invertScreen: 'Invert screen', autoScreenOff: 'Auto screen off',
};

const show = (v: unknown): string => (typeof v === 'boolean' ? (v ? 'on' : 'off') : v === undefined || v === null || v === '' ? '(empty)' : String(v));

export function readChanges(): CfChange[] {
  try { const a = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}

export function pickTracked(form: Record<string, unknown>): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const k of Object.keys(TRACKED)) { if (k in form) { o[k] = form[k]; } }
  return o;
}

/** Compare two snapshots, store the differences (newest first) and return them. */
export function recordChanges(before: Record<string, unknown>, after: Record<string, unknown>): CfChange[] {
  const t = Date.now();
  const diff: CfChange[] = [];
  for (const k of Object.keys(TRACKED)) {
    if (!(k in after)) { continue; }
    if (String(before[k]) !== String(after[k])) { diff.push({ t, what: TRACKED[k], from: show(before[k]), to: show(after[k]) }); }
  }
  if (diff.length) {
    try { localStorage.setItem(KEY, JSON.stringify([...diff, ...readChanges()].slice(0, MAX))); } catch { /* ignore */ }
  }
  return diff;
}

export function clearChanges(): void { try { localStorage.removeItem(KEY); } catch { /* ignore */ } }
