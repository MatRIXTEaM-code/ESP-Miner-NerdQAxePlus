const KEY = 'cfInputMaxA';

/** Input-current bar maximum chosen by the user in this browser (amps); 0 = use the board's own value. */
export function getInputMaxA(): number {
  try { const n = Number(localStorage.getItem(KEY)); return Number.isFinite(n) && n > 0 ? n : 0; } catch { return 0; }
}
export function setInputMaxA(v: number): void {
  try { if (v > 0) { localStorage.setItem(KEY, String(v)); } else { localStorage.removeItem(KEY); } } catch { /* ignore */ }
}
