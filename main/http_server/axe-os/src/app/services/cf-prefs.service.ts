import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

/** Every extra the UI offers is a choice. Stored in this browser only. */
export interface CfPrefs {
  celebrate: boolean;       // banner when a new all-time best share arrives
  sound: boolean;           // short chime with the banner
  notifyBest: boolean;      // browser notification for a new best share (needs "Notify me" on)
  notifyProblems: boolean;  // browser notification when shares stop arriving (needs "Notify me" on)
  chips: boolean;           // warning chips in the top bar
  profileBar: boolean;      // profile switcher in the top bar (profiles saved in the Lab)
  problems: boolean;        // plain-language problem strip under the status bar
  market: boolean;          // fetch price and retarget data from mempool.space in this browser
  fahrenheit: boolean;      // show temperatures in °F (charts and the Lab stay in °C)
  setupHidden: boolean;     // hide the setup checklist on the dashboard
  updateCheck: boolean;     // top-bar chip when a newer release exists (this browser asks GitHub, at most every 6 hours)
  hiddenPanels: string[];   // dashboard panels the user switched off
}

const KEY = 'cfPrefs';
const DEFAULTS: CfPrefs = { celebrate: true, sound: false, notifyBest: true, notifyProblems: true, chips: true, problems: true, profileBar: true, market: false, fahrenheit: false, setupHidden: false, updateCheck: false, hiddenPanels: [] };

@Injectable({ providedIn: 'root' })
export class CfPrefsService {
  public readonly prefs$ = new BehaviorSubject<CfPrefs>(this.load());

  public get value(): CfPrefs { return this.prefs$.value; }

  public set<K extends keyof CfPrefs>(k: K, v: CfPrefs[K]): void {
    const next = { ...this.prefs$.value, [k]: v };
    this.prefs$.next(next);
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* ignore */ }
  }

  private load(): CfPrefs {
    try {
      const o = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (o && typeof o === 'object') { return { ...DEFAULTS, ...o }; }
    } catch { /* ignore */ }
    return { ...DEFAULTS };
  }
}
