import { setMinerName } from '../utils/filename';
import { overdueTasks } from '../utils/maintenance';
import { Component, HostListener, OnDestroy, OnInit } from '@angular/core';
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
        guide:    { key: '', sub: 'How to look after your miner: routine, normal readings, paste and troubleshooting', icon: 'book-open-outline' },
        lab:      { key: '', sub: 'Find the most efficient frequency and voltage for your miner, safely', icon: 'flash-outline' },
        'can-fleet': { key: '', sub: 'CAN bus fleet overview', icon: 'share-outline' },
    };

    /** Top-bar identity chips (read once per page load). */
    minerName = '';
    minerHost = window.location.hostname;
    minerPool = '';
    /** maintenance jobs that are overdue (schedule is kept in the Lab, in this browser) */
    maintDue: string[] = [];
    private refreshMaint(): void { this.maintDue = overdueTasks().map(t => t.name); }
    /** newer release on GitHub (only when the user switched the check on) */
    updateTag = '';
    private static parseVer(v: string): number[] | null {
        const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-cf(\d+))?/.exec(v || '');
        return m ? [+m[1], +m[2], +m[3], m[4] ? +m[4] : 0] : null;
    }
    private checkUpdate(fw: string): void {
        if (!this.prefs.value.updateCheck) { return; }
        const cur = PagesComponent.parseVer(fw);
        if (!cur) { return; }   // branch builds report a commit id, so there is nothing to compare
        const KEY = 'cfUpdateCheck';
        const verdict = (tag: string) => {
            const nv = PagesComponent.parseVer(tag);
            if (nv && nv.some((n, i) => n !== cur[i]) && (nv[0] - cur[0] || nv[1] - cur[1] || nv[2] - cur[2] || nv[3] - cur[3]) > 0) { this.updateTag = tag; }
        };
        try {
            const c = JSON.parse(localStorage.getItem(KEY) || 'null');
            if (c && Date.now() - c.t < 6 * 3600 * 1000) { verdict(c.tag); return; }
        } catch { /* ignore */ }
        this.http.get<any[]>('https://api.github.com/repos/MatRIXTEaM-code/ESP-Miner-NerdQAxePlus/releases?per_page=8').pipe(catchError(() => of(null))).subscribe(list => {
            const rel = (list || []).filter(r => !r.draft && PagesComponent.parseVer(r.tag_name)).sort((a, b) => {
                const x = PagesComponent.parseVer(a.tag_name)!, y = PagesComponent.parseVer(b.tag_name)!;
                return (y[0] - x[0]) || (y[1] - x[1]) || (y[2] - x[2]) || (y[3] - x[3]);
            })[0];
            if (!rel) { return; }
            try { localStorage.setItem(KEY, JSON.stringify({ t: Date.now(), tag: rel.tag_name })); } catch { /* ignore */ }
            verdict(rel.tag_name);
        });
    }
    /** firmware and web UI built from different commits: shown on every page */
    verMismatch = '';
    /** keyboard shortcut past the top bar: moves focus to the page body */
    public skipToMain(): void {
        const el = document.querySelector('router-outlet')?.nextElementSibling as HTMLElement | null;
        if (el) { el.setAttribute('tabindex', '-1'); el.focus(); el.scrollIntoView({ block: 'start' }); }
    }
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


    /** Command palette (Ctrl+K / Cmd+K, or the Search button): jump to any page or settings section. */
    paletteOpen = false;
    paletteQ = '';
    paletteIdx = 0;
    private static readonly PALETTE: { label: string; hint: string; link: string; jump?: string }[] = [
        { label: 'Dashboard', hint: 'Live hashrate, shares, health', link: '/pages/home' },
        { label: 'Efficiency Lab', hint: 'Find your best frequency and voltage', link: '/pages/lab' },
        { label: 'Wall display', hint: 'Full-screen read-only view', link: '/pages/wall' },
        { label: 'Care guide', hint: 'How to look after your miner', link: '/pages/guide' },
        { label: 'Maintenance schedule', hint: 'Cleaning, paste, firmware reminders', link: '/pages/lab', jump: 'maintenance' },
        { label: 'Settings', hint: 'Wi-Fi, pools, ASIC, fans, display', link: '/pages/settings' },
        { label: 'Wi-Fi and backup Wi-Fi', hint: 'Settings', link: '/pages/settings', jump: 'cfg-wifi' },
        { label: 'Pools and coinbase check', hint: 'Settings', link: '/pages/settings', jump: 'cfg-pool' },
        { label: 'Frequency and core voltage', hint: 'Settings', link: '/pages/settings', jump: 'cfg-asic' },
        { label: 'Fans and temperature', hint: 'Settings', link: '/pages/settings', jump: 'cfg-fan' },
        { label: 'Timezone and daily schedule', hint: 'Settings', link: '/pages/settings', jump: 'cfg-misc' },
        { label: 'Backup and restore settings', hint: 'Settings', link: '/pages/settings', jump: 'cfg-misc' },
        { label: 'Alerts and webhook', hint: 'Discord and other notifications', link: '/pages/alert' },
        { label: 'Security and one-time passwords', hint: 'Log in, trusted sessions', link: '/pages/security' },
        { label: 'System and diagnostics', hint: 'Updates, logs, support info', link: '/pages/system' },
        { label: 'Swarm', hint: 'Every miner on your network', link: '/pages/swarm' },
        { label: 'InfluxDB', hint: 'Stream telemetry', link: '/pages/influxdb' },
    ];
    get paletteItems() {
        const q = this.paletteQ.trim().toLowerCase();
        const all = PagesComponent.PALETTE;
        if (!q) { return all; }
        const words = q.split(/\s+/);
        return all.filter(i => words.every(w => (i.label + ' ' + i.hint).toLowerCase().includes(w)));
    }
    openPalette(): void { this.paletteOpen = true; this.paletteQ = ''; this.paletteIdx = 0; setTimeout(() => document.getElementById('cfPaletteInput')?.focus(), 30); }
    closePalette(): void { this.paletteOpen = false; }
    runPalette(i?: number): void {
        const it = this.paletteItems[i ?? this.paletteIdx];
        if (!it) { return; }
        this.paletteOpen = false;
        try { if (it.jump) { sessionStorage.setItem('cfJump', it.jump); } } catch { /* ignore */ }
        this.router.navigateByUrl(it.link);
    }
    paletteKey(e: KeyboardEvent): void {
        const n = this.paletteItems.length;
        if (e.key === 'ArrowDown') { e.preventDefault(); this.paletteIdx = n ? (this.paletteIdx + 1) % n : 0; }
        else if (e.key === 'ArrowUp') { e.preventDefault(); this.paletteIdx = n ? (this.paletteIdx - 1 + n) % n : 0; }
        else if (e.key === 'Enter') { e.preventDefault(); this.runPalette(); }
    }
    @HostListener('document:keydown', ['$event'])
    onGlobalKey(e: KeyboardEvent): void {
        if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); this.paletteOpen ? this.closePalette() : this.openPalette(); }
        else if (e.key === 'Escape' && this.paletteOpen) { this.closePalette(); }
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
            setMinerName(this.minerName);
            const fw = String(sys?.version || ''), web = String(getAppVersion() || '');
            this.checkUpdate(fw);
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
        ).subscribe(() => { this.markActiveItem(); this.updateHero(); this.refreshMaint(); });
        this.refreshMaint();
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
            this.heroTitle = h.key ? this.translateService.instant(h.key) : (seg === 'lab' ? 'Efficiency Lab' : seg === 'guide' ? 'Care guide' : 'CAN Fleet');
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
