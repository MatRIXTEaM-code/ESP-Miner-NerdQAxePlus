/** Maintenance schedule. Dates are kept in this browser only. Intervals are cautious guides, not rules. */
export interface MaintTask { id: string; name: string; days: number; why: string; how: string[]; }

export const MAINT_TASKS: MaintTask[] = [
  { id: 'dust', name: 'Clean dust from heatsink, fans and vents', days: 30,
    why: 'Dust is the commonest reason a miner slowly runs hotter.',
    how: ['Power off and unplug the miner first.', 'Hold each fan blade still so it cannot overspin, then use short bursts of compressed air or a soft brush.', 'Wipe with a dry, lint-free cloth. No liquids or harsh chemicals on the board.', 'Plug in again and check the temperatures after 10 minutes.'] },
  { id: 'fans', name: 'Check fans spin freely and vents are clear', days: 30,
    why: 'A tiring fan shows up as higher temperatures long before it stops.',
    how: ['On the dashboard, the fan rings should show a steady RPM.', 'Listen for rattling or a rising noise.', 'Keep at least a hand\'s width of free space around the intake and outlet.'] },
  { id: 'firmware', name: 'Look for a new firmware release', days: 60,
    why: 'Updates carry fixes. Always flash the firmware and the web UI file from the same release.',
    how: ['Settings, Backup: download a backup first.', 'Turn on the update chip in Settings or look on the GitHub releases page.', 'After updating, check the version, hashrate and temperatures.'] },
  { id: 'power', name: 'Inspect power supply, plug and cable', days: 90,
    why: 'A weak supply or a warm connector causes drops and crashes.',
    how: ['Check the plug and the DC connector are not warm, discoloured or loose.', 'Look for fraying or kinks in the cable.', 'The top bar warns if the input voltage drops below 11.6 V.'] },
  { id: 'paste', name: 'Check thermal paste and heatsink contact', days: 365,
    why: 'Paste dries and pumps out over months of heating and cooling. Typical signs: temperatures up 5 °C or more at the same settings, or one chip noticeably worse than the others.',
    how: ['Power off, unplug and wait a minute.', 'Remove the heatsink and clean both surfaces with 90% or stronger isopropyl alcohol until bright.', 'Put a grain-of-rice dot of non-conductive paste on each chip. Do not spread it; the heatsink pressure does that.', 'Refit straight down and tighten evenly in a cross pattern. Do not over-tighten.', 'Avoid liquid metal and electrically conductive paste: a spill can short the board.'] },
];

interface Store { start: number; done: Record<string, number>; days: Record<string, number>; }
const KEY = 'cfMaint';
const DAY = 86400000;

export function loadMaint(): Store | null {
  try { const o = JSON.parse(localStorage.getItem(KEY) || 'null'); return o && typeof o === 'object' ? { start: o.start || Date.now(), done: o.done || {}, days: o.days || {} } : null; } catch { return null; }
}
export function startMaint(): Store {
  const s = loadMaint() || { start: Date.now(), done: {}, days: {} };
  saveMaint(s);
  return s;
}
export function saveMaint(s: Store): void { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* ignore */ } }

export function intervalDays(t: MaintTask, s: Store): number { const d = Number(s.days[t.id]); return d >= 1 ? d : t.days; }
/** Days until due: negative when overdue. The clock starts the day the schedule was first opened. */
export function daysLeft(t: MaintTask, s: Store, now = Date.now()): number {
  const last = s.done[t.id] || s.start;
  return Math.ceil((last + intervalDays(t, s) * DAY - now) / DAY);
}
export function overdueTasks(): MaintTask[] {
  const s = loadMaint();
  return s ? MAINT_TASKS.filter(t => daysLeft(t, s) < 0) : [];
}
