/** Human-readable difficulty: 36504569147 -> "36.5 G". */
export function fmtDiff(v: number): string {
  if (!Number.isFinite(v) || v <= 0) { return '-'; }
  const u = ['', ' K', ' M', ' G', ' T', ' P'];
  let i = 0;
  while (v >= 1000 && i < u.length - 1) { v /= 1000; i++; }
  return (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + u[i];
}
