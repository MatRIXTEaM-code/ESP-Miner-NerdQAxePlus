/** Service snapshots (saved on the miner), the before/after comparison and the burn-in checklist. */

export interface SnapChip { h: number; e: number; t: number; }   // GH/s valid, % hardware errors, deg C
export interface Snap {
  at: number;        // epoch ms
  label: string;
  up: number;        // uptime, s
  hr: number;        // hashrate, GH/s (1 h)
  w: number;         // watts
  f: number;         // ASIC MHz
  v: number;         // core volts
  t: number;         // hottest ASIC, deg C
  vt: number;        // regulator, deg C
  fr: number;        // fan rpm
  fp: number;        // fan %
  rj: number;        // rejected shares, %
  ch: SnapChip[];
}

export interface CompareRow { name: string; before: string; now: string; delta: string; tone: 'good' | 'bad' | 'same'; }

const num = (x: any): number => Number(x) || 0;

export function snapFromDash(d: any, label: string): Snap | null {
  if (!d?.performance || !d?.power || !d?.thermal) { return null; }
  const chips: { hashRate: number; errorHashRate: number }[] = d.performance.chips || [];
  const temps: number[] = d.thermal.asicTemps || [];
  const acc = num(d.performance.sharesAccepted), rej = num(d.performance.sharesRejected);
  const r1 = (x: number) => Math.round(x * 10) / 10;
  // a single-fan unit reports the second fan as 0 rpm: use the fan that actually turns
  const fans: { rpm: number; speed: number }[] = (d.thermal.fans || []).map((f: any) => ({ rpm: num(f?.rpm), speed: num(f?.speed) }));
  const fan = fans.reduce((m, f) => (f.rpm > m.rpm ? f : m), { rpm: 0, speed: fans[0]?.speed || 0 });
  return {
    at: Date.now(),
    label: (label || 'Snapshot').slice(0, 24),
    up: num(d.system?.uptime),
    hr: r1(snapHash(d)),
    w: r1(num(d.power.watts)),
    f: Math.round(num(d.performance.frequency)),
    v: Math.round(num(d.power.coreVoltageActual) * 1000) / 1000,
    t: r1(num(d.thermal.asicTemp)),
    vt: r1(num(d.thermal.vrTemp)),
    fr: Math.round(fan.rpm),
    fp: Math.round(fan.speed),
    rj: acc + rej > 0 ? r1(rej / (acc + rej) * 100) : 0,
    ch: chips.map((c, i) => {
      const h = num(c.hashRate), e = num(c.errorHashRate);
      return { h: Math.round(h), e: r1(h + e > 0 ? e / (h + e) * 100 : 0), t: r1(num(temps[i])) };
    }),
  };
}

/** the average that is already meaningful: the 1 hour average is nonsense in the first hour after a restart */
function snapHash(d: any): number {
  const up = num(d.system?.uptime);
  const a = up < 900 ? [d.performance.hashRate1m, d.performance.hashRate10m, d.performance.hashRate]
    : up < 3600 ? [d.performance.hashRate10m, d.performance.hashRate1m, d.performance.hashRate]
    : [d.performance.hashRate1h, d.performance.hashRate10m, d.performance.hashRate];
  for (const x of a) { if (num(x) > 0) { return num(x); } }
  return 0;
}

export function jth(s: { w: number; hr: number }): number { return s.hr > 0 ? s.w / (s.hr / 1000) : 0; }

/** compare a saved snapshot with how the miner is now; for every row, lower is better except hashrate */
export function compareSnaps(a: Snap, b: Snap): { rows: CompareRow[]; sameSettings: boolean } {
  const rows: CompareRow[] = [];
  const add = (name: string, x: number, y: number, unit: string, lowerBetter: boolean, tol: number, dp = 1) => {
    const d = y - x;
    const tone: CompareRow['tone'] = Math.abs(d) <= tol ? 'same' : ((d < 0) === lowerBetter ? 'good' : 'bad');
    rows.push({ name, before: x.toFixed(dp) + unit, now: y.toFixed(dp) + unit, delta: (d > 0 ? '+' : '') + d.toFixed(dp) + unit, tone });
  };
  add('Hottest ASIC', a.t, b.t, ' °C', true, 0.9);
  add('Regulator', a.vt, b.vt, ' °C', true, 1.5);
  add('Fan speed', a.fr, b.fr, ' rpm', true, 80, 0);
  add('Power', a.w, b.w, ' W', true, 1.5);
  add('Hashrate', a.hr / 1000, b.hr / 1000, ' TH/s', false, 0.05, 2);
  add('Efficiency', jth(a), jth(b), ' J/TH', true, 0.2);
  add('Rejected shares', a.rj, b.rj, ' %', true, 0.2);
  const n = Math.min(a.ch.length, b.ch.length);
  for (let i = 0; i < n; i++) {
    add(`Chip ${i + 1} errors`, a.ch[i].e, b.ch[i].e, ' %', true, 0.3);
    if (a.ch[i].t > 0 && b.ch[i].t > 0) { add(`Chip ${i + 1} temperature`, a.ch[i].t, b.ch[i].t, ' °C', true, 0.9); }
  }
  return { rows, sameSettings: Math.abs(a.f - b.f) < 2 && Math.abs(a.v - b.v) < 0.006 };
}

export interface BurnCheck { name: string; ok: boolean; text: string; }

/** Burn-in after service: every check must pass; `hours` is how long the miner has been running since the service. */
export function burnIn(d: any, base: Snap | null, hours: number): BurnCheck[] {
  const out: BurnCheck[] = [];
  if (!d?.performance) { return out; }
  const up = num(d.system?.uptime) / 3600;
  out.push({ name: `Running ${hours} hours without a restart`, ok: up >= hours, text: up >= hours ? `Up for ${up.toFixed(1)} h.` : `Up for ${up.toFixed(1)} h of ${hours} h. A restart resets this.` });
  const chips: { hashRate: number; errorHashRate: number }[] = d.performance.chips || [];
  const want = num(d.performance.asicCount), found = num(d.performance.chipsDetected);
  out.push({ name: 'All chips found', ok: want > 0 && (found === 0 || found === want) && chips.length === want, text: found && found !== want ? `${found} of ${want} chips answered at start-up.` : `${want} chips.` });
  const hr = chips.map(c => num(c.hashRate));
  const weak = hr.map((v, i) => ({ i, v, avg: hr.filter((_, j) => j !== i).reduce((x, y) => x + y, 0) / Math.max(1, hr.length - 1) })).filter(x => x.avg > 50 && x.v < x.avg * 0.85);
  out.push({ name: 'No weak chip', ok: weak.length === 0 && hr.length > 0, text: weak.length ? `Chip ${weak.map(x => x.i + 1).join(', ')} hashes more than 15% below the others.` : 'Every chip within 15% of the others.' });
  const err = chips.map(c => { const h = num(c.hashRate), e = num(c.errorHashRate); return h + e > 0 ? e / (h + e) * 100 : 0; });
  const worst = err.length ? Math.max(...err) : 0;
  const lim = base && base.ch.length === err.length ? Math.max(1.5, Math.max(...base.ch.map(c => c.e))) : 1.5;
  out.push({ name: 'Chip errors low', ok: worst <= lim, text: `Worst chip ${worst.toFixed(1)}% (limit ${lim.toFixed(1)}%).` });
  const acc = num(d.performance.sharesAccepted), rej = num(d.performance.sharesRejected);
  const rp = acc + rej > 20 ? rej / (acc + rej) * 100 : 0;
  out.push({ name: 'Rejected shares under 1%', ok: rp < 1, text: acc + rej > 20 ? `${rp.toFixed(2)}% rejected.` : 'Too few shares to judge yet.' });
  const h1 = num(d.performance.hashRate1h), h10 = num(d.performance.hashRate10m);
  out.push({ name: 'Hashrate steady', ok: h1 > 0 && Math.abs(h10 - h1) / h1 < 0.05, text: h1 > 0 ? `10 minute average ${(h10 / 1000).toFixed(2)} TH/s, 1 hour ${(h1 / 1000).toFixed(2)} TH/s.` : 'No hashrate yet.' });
  if (base) {
    const t = num(d.thermal?.asicTemp);
    out.push({ name: 'Not hotter than before service', ok: t <= base.t + 1, text: `${t.toFixed(1)} °C now, ${base.t.toFixed(1)} °C before.` });
  }
  return out;
}

export interface ServiceVerdict { ready: boolean; wait: string; lines: { text: string; tone: 'good' | 'bad' | 'same' }[]; summary: string; }

/** After-service verdict: waits for an hour of steady mining, then says what changed for each chip against the saved snapshot. */
export function serviceVerdict(d: any, base: Snap | null): ServiceVerdict {
  const none: ServiceVerdict = { ready: false, wait: '', lines: [], summary: '' };
  if (!d?.performance || !base) { return none; }
  const upMin = num(d.system?.uptime) / 60;
  const h1 = num(d.performance.hashRate1h), h10 = num(d.performance.hashRate10m);
  const settled = h1 > 0 && Math.abs(h10 - h1) / h1 < 0.05;
  if (upMin < 60 || !settled) {
    return { ...none, wait: upMin < 60 ? `Wait ${Math.ceil(60 - upMin)} more minutes of steady mining (no restarts) for a fair reading.` : 'Hashrate is still settling. Check again in a few minutes.' };
  }
  const now = snapFromDash(d, 'Now');
  if (!now || now.ch.length !== base.ch.length) { return { ...none, wait: 'The chip count differs from the snapshot, so a per-chip verdict is not possible.' }; }
  const lines: ServiceVerdict['lines'] = [];
  let stuck = -1;
  now.ch.forEach((c, i) => {
    const b = base.ch[i];
    const tol = Math.max(0.3, b.e * 0.25);
    const de = c.e - b.e, dt = c.t - b.t;
    const tone: 'good' | 'bad' | 'same' = de <= -tol ? 'good' : de >= tol ? 'bad' : 'same';
    const word = tone === 'good' ? 'improved' : tone === 'bad' ? 'worse' : 'about the same';
    const tt = b.t > 0 && c.t > 0 ? `, temperature ${dt > 0 ? '+' : ''}${dt.toFixed(1)} °C` : '';
    lines.push({ tone, text: `Chip ${i + 1}: errors ${b.e.toFixed(1)}% → ${c.e.toFixed(1)}% (${word})${tt}.` });
    if (b.e >= 1.5 && c.e >= 1.5 && tone !== 'good' && stuck < 0) { stuck = i; }
  });
  let summary = 'The chips look fine after the service.';
  if (stuck >= 0) { summary = `Chip ${stuck + 1} still has high errors, so the paste is probably not the cause. Next steps: re-seat the heatsink once more, then try one frequency step lower (the Chip test does this for you) and see whether its errors fall faster than the others'. If they do not, the chip or its power connection may be at fault.`; }
  else if (lines.some(l => l.tone === 'bad')) { summary = 'One or more chips got worse. Check the heatsink seating and repaste on those chips.'; }
  else if (lines.every(l => l.tone === 'good' || l.tone === 'same') && lines.some(l => l.tone === 'good')) { summary = 'The service helped. Save an "After service" snapshot to keep this result.'; }
  return { ready: true, wait: '', lines, summary };
}
