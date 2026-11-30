import { Component, OnDestroy, OnInit } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { NavigationEnd, Router } from '@angular/router';
import { TranslateService } from '@ngx-translate/core';
import { NbMenuItem, NbThemeService } from '@nebular/theme';
import { catchError, filter } from 'rxjs/operators';
import { of, Subscription } from 'rxjs';
import { IIdentifyV2 } from '../models/IIdentifyV2';
import { NbToastrService } from '@nebular/theme';
import { SystemService } from '../services/system.service';
import { CfHealthService } from '../services/cf-health.service';
import { CfLabService } from '../services/cf-lab.service';
import { CfPrefsService } from '../services/cf-prefs.service';
import { fmtDiff } from '../utils/format-diff';
import { getAppVersion } from '../app.module';

@Component({
    selector: 'ngx-pages',
    styleUrls: ['pages.component.scss'],
    templateUrl: './pages.component.html',
  })
  export class PagesComponent implements OnInit, OnDestroy {
    menu: NbMenuItem[] = [];

    /** CopyForge theme: show the HUD page banner. */
    isCopyForge = false;
    heroTitle = '';
    heroSub = '';
    heroIcon = '';
    showHero = false;
    private themeSub?: Subscription;

    private static readonly HERO: Record<string, { key: string; sub: string; icon: string }> = {
        settings: { key: 'NAVIGATION.SETTINGS', sub: 'Tune the ASIC, pools, fans, network and display', icon: 'settings-2-outline' },
        swarm:    { key: 'NAVIGATION.SWARM', sub: 'Every miner on your network in one view', icon: 'share-outline' },
        influxdb: { key: 'NAVIGATION.INFLUXDB', sub: 'Stream miner telemetry into InfluxDB', icon: 'archive' },
        alert:    { key: 'NAVIGATION.ALERTS', sub: 'Get notified when something needs attention', icon: 'bell-outline' },
        security: { key: 'NAVIGATION.SECURITY', sub: 'One-time passwords and trusted sessions', icon: 'shield-outline' },
        lab:      { key: '', sub: 'Find the most efficient frequency and voltage for your miner, safely', icon: 'flash-outline' },
        'can-fleet': { key: '', sub: 'CAN bus fleet overview', icon: 'share-outline' },
    };

    /** Top-bar identity chips (read once per page load). */
    minerName = '';
    minerHost = window.location.hostname;
    minerPool = '';
    /** firmware and web UI built from different commits: shown on every page */
    verMismatch = '';
    /** first-visit welcome card (dismissal is remembered in this browser only) */
    showWelcome = false;
    public dismissWelcome(): void {
        this.showWelcome = false;
        try { localStorage.setItem('cfWelcomed', '1'); } catch { /* ignore */ }
    }

    private canEnabled = false;
    private langSub?: Subscription;
    private routerSub?: Subscription;

    constructor(
        private translateService: TranslateService,
        private http: HttpClient,
        private router: Router,
        private themeService: NbThemeService,
        public health: CfHealthService,
        public lab: CfLabService,
        public prefs: CfPrefsService,
        private toastr: NbToastrService,
        private sys: SystemService,
    ) {}

    /** One-tap profile switcher (profiles are the ones saved in the Lab, kept in this browser). */
    profileList: { name: string; freq: number; volt: number }[] = [];
    profileIdx = -1;
    profileBusy = false;
    loadProfiles(): void {
        try {
            const p = JSON.parse(localStorage.getItem('cfProfiles') || '[]');
            this.profileList = Array.isArray(p) ? p.filter((x: any) => x && x.name && x.freq > 0 && x.volt > 0).slice(0, 12) : [];
        } catch { this.profileList = []; }
        if (this.profileIdx >= this.profileList.length) { this.profileIdx = -1; }
    }
    async applyProfileNow(): Promise<void> {
        const p = this.profileList[this.profileIdx];
        if (!p || this.profileBusy || this.lab.running) { return; }
        if (!window.confirm(`Switch the miner to "${p.name}" (${p.freq} MHz, ${p.volt} mV)? Watch hashrate and rejected shares for a few minutes afterwards.`)) { return; }
        this.profileBusy = true;
        try {
            if (!(await this.lab.ensureAuth())) { this.profileBusy = false; return; }
            await this.lab.applySetting(p.freq, p.volt);
            this.toastr.success(`${p.name} applied: ${p.freq} MHz / ${p.volt} mV.`, 'Profile');
        } catch {
            this.toastr.danger('Could not change settings. If one-time passwords are on, log in first on the Security page.', 'Profile');
        }
        this.profileBusy = false;
    }

    /** New-best-share banner. */
    celebrate: { text: string } | null = null;
    private celebrateTimer?: any;
    private bestSub?: Subscription;

    ngOnInit(): void {
        // Build the menu synchronously first so nb-menu initialises with real
        // items (its initial active-item detection only runs once, at init).
        this.buildMenu();

        this.isCopyForge = this.themeService.currentTheme === 'copyforge';
        this.themeSub = this.themeService.onThemeChange().subscribe(t => {
            this.isCopyForge = t.name === 'copyforge';
            this.updateHero();
        });
        this.updateHero();
        this.health.start();
        try { this.showWelcome = localStorage.getItem('cfWelcomed') !== '1'; } catch { this.showWelcome = false; }
        this.pullDaily();
        this.sys.getSettingsV2().subscribe({ next: st => this.health.setTimezone(st.timezone), error: () => { /* keep quiet */ } });
        this.dailyTimer = setInterval(() => this.pullDaily(), 3 * 3600 * 1000);
        this.loadProfiles();
        this.bestSub = this.health.best$.subscribe(b => {
            if (!this.prefs.value.celebrate) { return; }
            this.celebrate = { text: fmtDiff(b.value) };
            clearTimeout(this.celebrateTimer);
            this.celebrateTimer = setTimeout(() => { this.celebrate = null; }, 9000);
        });

        this.http.get<IIdentifyV2>('/api/v2/identify').pipe(
            catchError(() => of(null))
        ).subscribe(info => {
            this.canEnabled = info?.can?.enabled === true;
            this.buildMenu();
        });

        this.http.get<any>('/api/v2/system').pipe(catchError(() => of(null))).subscribe(sys => {
            this.minerName = sys?.network?.hostname || '';
            const fw = String(sys?.version || ''), web = String(getAppVersion() || '');
            this.verMismatch = fw && web && fw !== web ? `Firmware ${fw} and web UI ${web} do not match. Flash both files from the same build.` : '';
        });
        this.http.get<any>('/api/v2/dashboard').pipe(catchError(() => of(null))).subscribe(d => {
            const p = (d?.pools || []).find((x: any) => x.active) || (d?.pools || [])[0];
            this.minerPool = p?.host ? `${p.host}:${p.port}` : '';
        });

        this.langSub = this.translateService.onLangChange.subscribe(() => {
            this.buildMenu();
        });

        // nb-menu re-computes the active item on NavigationEnd, but because our
        // menu array is (re)built asynchronously after init, the highlight for
        // the current route can be lost. Re-mark the active item on navigation.
        this.routerSub = this.router.events.pipe(
            filter(e => e instanceof NavigationEnd),
        ).subscribe(() => { this.markActiveItem(); this.updateHero(); });
    }

    ngOnDestroy(): void {
        this.langSub?.unsubscribe();
        this.routerSub?.unsubscribe();
        this.themeSub?.unsubscribe();
        this.bestSub?.unsubscribe();
        clearTimeout(this.celebrateTimer);
        clearInterval(this.dailyTimer);
    }

    private dailyTimer?: any;
    /** The miner's daily log feeds the maintenance-due check; fetched now and every 3 hours. */
    private pullDaily(): void {
        this.sys.getDaily().subscribe({ next: d => this.health.setDaily(d as any), error: () => { /* older firmware */ } });
    }

    private updateHero(): void {
        const url = (this.router.url || '').split(/[?#]/)[0];
        const seg = url.replace(/^\/pages\//, '').split('/')[0];
        const h = PagesComponent.HERO[seg];
        this.showHero = !!h;
        if (h) {
            this.heroTitle = h.key ? this.translateService.instant(h.key) : (seg === 'lab' ? 'Efficiency Lab' : 'CAN Fleet');
            this.heroSub = h.sub;
            this.heroIcon = h.icon;
        }
    }

    /**
     * Marks the menu item matching the current URL as `selected` so Nebular adds
     * the `.active` class (used by the Gaia theme for the highlighted item).
     * Works with HashLocationStrategy: `router.url` is the path without the hash.
     */
    private markActiveItem(): void {
        const url = (this.router.url || '').split(/[?#]/)[0];
        for (const item of this.menu) {
            item.selected = !!item.link && (url === item.link || url.startsWith(item.link + '/'));
        }
    }

    private buildMenu(): void {
        const items: NbMenuItem[] = [
            {
                title: this.translateService.instant('NAVIGATION.DASHBOARD'),
                icon: 'home-outline',
                link: '/pages/home',
                home: true,
            },
            {
                title: this.translateService.instant('NAVIGATION.SWARM'),
                icon: 'share-outline',
                link: '/pages/swarm',
            },
            {
                title: this.translateService.instant('NAVIGATION.SETTINGS'),
                icon: 'settings-2-outline',
                link: '/pages/settings',
            },
            {
                title: 'Efficiency Lab',
                icon: 'flash-outline',
                link: '/pages/lab',
            },
            {
                title: this.translateService.instant('NAVIGATION.INFLUXDB'),
                icon: 'archive',
                link: '/pages/influxdb',
            },
            {
                title: this.translateService.instant('NAVIGATION.ALERTS'),
                icon: 'bell-outline',
                link: '/pages/alert',
            },
            {
                title: this.translateService.instant('NAVIGATION.SECURITY'),
                icon: 'shield-outline',
                link: '/pages/security',
            },
        ];

        if (this.canEnabled) {
            items.push({
                title: 'CAN Fleet',
                icon: 'share-outline',
                link: '/pages/can-fleet',
            });
        }

        items.push({
            title: this.translateService.instant('NAVIGATION.SYSTEM'),
            icon: 'menu-outline',
            link: '/pages/system',
        });

        this.menu = items;
        this.markActiveItem();
    }
}
