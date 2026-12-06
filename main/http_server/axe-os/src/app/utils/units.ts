/** Temperature unit choice (this browser only). Stored inside the "cfPrefs" object. */
export function useFahrenheit(): boolean {
  try { return !!(JSON.parse(localStorage.getItem('cfPrefs') || 'null') || {}).fahrenheit; } catch { return false; }
}
/** Convert a Celsius reading for display. */
export function tempVal(c: any): number {
  const n = Number(c) || 0;
  return useFahrenheit() ? n * 9 / 5 + 32 : n;
}
export function tempUnit(): string { return useFahrenheit() ? 'F' : 'C'; }
