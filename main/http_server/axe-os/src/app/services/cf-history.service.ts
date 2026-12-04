import { Injectable } from '@angular/core';

/** One stored minute. */
export interface CfHistPoint { t: number; h: number; w: number; c: number; a: number; r: number; }

/**
 * Long-term history kept in THIS browser (IndexedDB), one reading per minute, 31 days.
 * The miner itself stores very little, so the browser remembers more. It only records while a
 * tab is open, so there will be gaps; InfluxDB is the answer for always-on history.
 */
@Injectable({ providedIn: 'root' })
export class CfHistoryService {
  private dbp?: Promise<IDBDatabase | null>;
  private lastMin = 0;
  private static readonly KEEP_MS = 31 * 24 * 3600 * 1000;

  private open(): Promise<IDBDatabase | null> {
    if (!this.dbp) {
      this.dbp = new Promise(resolve => {
        try {
          const req = indexedDB.open('cf-history', 1);
          req.onupgradeneeded = () => { req.result.createObjectStore('m', { keyPath: 't' }); };
          req.onsuccess = () => { resolve(req.result); this.prune(req.result); };
          req.onerror = () => resolve(null);
          req.onblocked = () => resolve(null);
        } catch { resolve(null); }
      });
    }
    return this.dbp;
  }

  private prune(db: IDBDatabase): void {
    try {
      const cutoff = Math.floor((Date.now() - CfHistoryService.KEEP_MS) / 60000);
      db.transaction('m', 'readwrite').objectStore('m').delete(IDBKeyRange.upperBound(cutoff));
    } catch { /* ignore */ }
  }

  /** Called with every dashboard payload; stores at most one point per minute. */
  public record(d: any): void {
    try {
      const m = Math.floor(Date.now() / 60000);
      if (m === this.lastMin) { return; }
      const h = (Number(d?.performance?.hashRate) || 0) / 1000;
      const w = Number(d?.power?.watts) || 0;
      if (h <= 0 && w <= 0) { return; }
      this.lastMin = m;
      const p: CfHistPoint = {
        t: m, h, w,
        c: Number(d?.thermal?.asicTemp) || 0,
        a: Number(d?.performance?.sharesAccepted) || 0,
        r: Number(d?.performance?.sharesRejected) || 0,
      };
      this.open().then(db => { if (db) { try { db.transaction('m', 'readwrite').objectStore('m').put(p); } catch { /* ignore */ } } });
    } catch { /* ignore */ }
  }

  /** Points newer than `days` days ago, oldest first. */
  public async read(days: number): Promise<CfHistPoint[]> {
    const db = await this.open();
    if (!db) { return []; }
    const from = Math.floor((Date.now() - days * 24 * 3600 * 1000) / 60000);
    return new Promise(resolve => {
      try {
        const req = db.transaction('m').objectStore('m').getAll(IDBKeyRange.lowerBound(from));
        req.onsuccess = () => resolve((req.result as CfHistPoint[]).sort((x, y) => x.t - y.t));
        req.onerror = () => resolve([]);
      } catch { resolve([]); }
    });
  }

  public async clear(): Promise<void> {
    const db = await this.open();
    if (!db) { return; }
    await new Promise<void>(resolve => {
      try { const tx = db.transaction('m', 'readwrite'); tx.objectStore('m').clear(); tx.oncomplete = () => resolve(); tx.onerror = () => resolve(); } catch { resolve(); }
    });
    this.lastMin = 0;
  }
}
