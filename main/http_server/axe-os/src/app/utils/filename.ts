/** Download file names that tell miners apart: <hostname>_<address>_<what>_<date>_<time>.<ext> */
let minerName = '';
export function setMinerName(n: string): void { minerName = (n || '').trim(); }

const clean = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

export function fileName(kind: string, ext: string): string {
  const d = new Date(), z = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}`;
  const ip = clean(window.location.hostname || ''), host = clean(minerName);
  const who = host && host.toLowerCase() !== ip.toLowerCase() ? (ip ? `${host}_${ip}` : host) : (ip || 'miner');
  return `${who}_${kind}_${stamp}.${ext}`;
}
