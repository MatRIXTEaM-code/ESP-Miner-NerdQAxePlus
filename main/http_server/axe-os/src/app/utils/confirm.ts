const KEY = 'cfAskRestart';

/** True unless the user has switched the restart confirmation off (kept in this browser only). */
export function askBeforeRestart(): boolean {
  try { return localStorage.getItem(KEY) !== '0'; } catch { return true; }
}
export function setAskBeforeRestart(v: boolean): void {
  try { localStorage.setItem(KEY, v ? '1' : '0'); } catch { /* ignore */ }
}
/** Returns true when it is fine to go ahead with the restart. */
/** Shutdown always asks, whatever the restart preference: it switches the ASICs off until the miner is restarted. */
export function confirmShutdown(what = 'the miner'): boolean {
  return window.confirm(`Shut down ${what}? The ASICs switch off and mining stops. Press Restart on this page when you want it to mine again.`);
}

export function confirmRestart(what = 'the miner'): boolean {
  return !askBeforeRestart() || window.confirm(`Restart ${what} now? Mining stops for about a minute.`);
}
