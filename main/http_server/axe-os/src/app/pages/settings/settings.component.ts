import { fileName } from '../../utils/filename';
import { sha256Hex } from '../../utils/sha256';
import { askBeforeRestart, setAskBeforeRestart } from '../../utils/confirm';
import { getInputMaxA, setInputMaxA } from '../../utils/input-max';
import { CfLabService } from '../../services/cf-lab.service';
import { CfPrefsService, CfPrefs } from '../../services/cf-prefs.service';
import { CfHealthService } from '../../services/cf-health.service';
import { firstValueFrom } from 'rxjs';
import { HttpErrorResponse, HttpEventType } from '@angular/common/http';
import { Component, OnInit, OnDestroy } from '@angular/core';
import { FormControl } from '@angular/forms';
import { combineLatest, map, Observable, catchError, of, shareReplay, startWith, Subscription, interval } from 'rxjs';
import { switchMap, tap, take } from 'rxjs/operators';
import { GithubUpdateService, UpdateStatus, VersionComparison, GithubRelease } from '../../services/github-update.service';
import { LoadingService } from '../../services/loading.service';
import { SystemService } from '../../services/system.service';
import { eASICModel } from '../../models/enum/eASICModel';
import { NbToastrService } from '@nebular/theme';
import { TranslateService } from '@ngx-translate/core';
import { IUpdateStatus } from 'src/app/models/IUpdateStatus';
import { OtpAuthService, EnsureOtpResult, EnsureOtpOptions } from '../../services/otp-auth.service';
import { ISettingsV2 } from '../../models/ISettingsV2';
import { getAppVersion } from 'src/app/app.module';

@Component({
  selector: 'app-settings',
  templateUrl: './settings.component.html',
  styleUrls: ['./settings.component.scss']
})
export class SettingsComponent implements OnInit, OnDestroy {

  public firmwareUpdateProgress: number = 0;
  public websiteUpdateProgress: number = 0;

  public deviceModel: string = "";
  public devToolsOpen: boolean = false;

  // Manual upload is always shown: the update endpoints are protected by the OTP check on the device.
  get isDangerZone(): boolean {
    return true;
  }
  public eASICModel = eASICModel;
  public asicModel!: eASICModel;

  public expectedFileName: string = "";
  public expectedFactoryFilename: string = "";

  public selectedFirmwareFile: File | null = null;
  public selectedWebsiteFile: File | null = null;

  public info$: Observable<ISettingsV2>;

  public isWebsiteUploading = false;
  public isFirmwareUploading = false;
  public isOneClickUpdate = false;

  private updateStatusSub?: Subscription;
  private sawRebooting = false;

  public currentStep: string = "";

  // New properties for enhanced update system
  public updateStatus: UpdateStatus = UpdateStatus.UNKNOWN;
  public UpdateStatus = UpdateStatus; // Make enum available in template
  public versionComparison: VersionComparison | null = null;
  public showChangelog: boolean = false;
  public changelog: string = '';
  public currentVersion: string = '';
  public currentWebVersion: string = '';

  public otpEnabled: boolean = false;

  // Enhanced progress tracking
  public otaProgress: number = 0;
  private rebootCheckInterval?: any;

  private normalizedModel: string = '';

  public keepConfigCtrl = new FormControl<boolean>(true);
  public includePrereleasesCtrl = new FormControl<boolean>(false);
  public releases$!: Observable<GithubRelease[]>;   // list shown in dropdown
  public selectedRelease: GithubRelease | null = null;
  private latestStableRelease: GithubRelease | null = null;

  constructor(
    private systemService: SystemService,
    private toastrService: NbToastrService,
    private loadingService: LoadingService,
    private githubUpdateService: GithubUpdateService,
    private translate: TranslateService,
    private otpAuth: OtpAuthService,
    private cfLab: CfLabService,
    public cfPrefs: CfPrefsService,
    public cfHealth: CfHealthService,
  ) {
    this.info$ = this.systemService.getSettingsV2().pipe(
      shareReplay({ refCount: true, bufferSize: 1 })
    );
  }

  ngOnInit() {
    this.loadMqtt();
    this.info$.pipe(this.loadingService.lockUIUntilComplete())
      .subscribe(info => {
        this.currentVersion = info.version;
        this.currentWebVersion = this.getAppVersion();
        //this.deviceModel = "NerdQAxe++";
        this.deviceModel = info.deviceModel;
        this.asicModel = info.asicModel;
        this.otpEnabled = !!info.otp;

        // Replace 'γ' with 'Gamma' if present and remove spaces
        // Keep special characters like + as GitHub releases use them
        this.normalizedModel = this.normalizeModel(this.deviceModel)
        this.expectedFileName = `esp-miner-${this.normalizedModel}.bin`;

        console.log('Device model from API:', this.deviceModel);
        console.log('Expected filename:', this.expectedFileName);

        // Update version status after we have both current version and latest release
        this.updateVersionStatus();
      });

    // Build releases$ AFTER info$ is available, and filter by asset existence
    this.releases$ = combineLatest([
      this.includePrereleasesCtrl.valueChanges.pipe(startWith(this.includePrereleasesCtrl.value)),
      this.info$
    ]).pipe(
      switchMap(([include]) =>
        this.githubUpdateService.getReleases(include).pipe(
          map(list =>
            (list ?? []).filter(r =>
              r.assets?.some(a => a.name === this.buildFactoryNameFor(r))
            )
          )
        )
      ),
      tap(list => {
        if (!this.selectedRelease || !list.find(r => r.id === this.selectedRelease!.id)) {
          this.selectedRelease = list[0] ?? null;
          this.updateSelectedReleaseDeps();
        }
      }),
      shareReplay({ refCount: true, bufferSize: 1 })
    );


    this.checkUpdateStatus();
  }

  private normalizeModel(model) {
    return model.replace(/γ/g, 'Gamma').replace(/\s+/g, '');
  }

  ngOnDestroy() {
    // Clear reboot check interval
    if (this.rebootCheckInterval) {
      clearInterval(this.rebootCheckInterval);
    }
  }

  /**
   * Start checking if device has rebooted and is back online
   */
  private startRebootCheck() {
    // Wait 5 seconds before starting to check (give device time to actually reboot)
    setTimeout(() => {
      let attemptCount = 0;
      const maxAttempts = 60; // Try for 60 seconds

      this.rebootCheckInterval = setInterval(() => {
        attemptCount++;

        // Try to fetch system info
        this.systemService.getInfo().subscribe({
          next: (info) => {
            // Device is back online!
            clearInterval(this.rebootCheckInterval);
            //this.updateStatusMessage = 'Reboot complete, reloading page...';

            // Reload page after a short delay
            setTimeout(() => {
              window.location.reload();
            }, 2000);
          },
          error: (err) => {
            // Device not ready yet, keep trying
            //this.updateStatusMessage = `Reboot in progress... (${attemptCount}/${maxAttempts})`;

            if (attemptCount >= maxAttempts) {
              clearInterval(this.rebootCheckInterval);
              //this.updateStatusMessage = 'The reboot is taking longer than expected. Please refresh manually.';
              this.isOneClickUpdate = false;
            }
          }
        });
      }, 1000); // Check every second
    }, 5000); // Wait 5 seconds before starting
  }

  public onFirmwareFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this.selectedFirmwareFile = input.files[0];
      this.hashFile(this.selectedFirmwareFile, 'fw');
    }
  }

  // ── flash assistant: backup first, sane file, right order ──
  public backupDone = false;
  public flashStep: '' | 'www' | 'reload' = '';
  private readonly WWW_SIZE = 3145728;   // the web partition image is always exactly 3 MB
  private preFlashOk(kind: 'fw' | 'www', file: File): boolean {
    if (kind === 'www' && file.size !== this.WWW_SIZE) {
      if (!window.confirm(`This www.bin is ${file.size} bytes, but a real one is exactly ${this.WWW_SIZE}. It is probably the wrong or a damaged file. Flash it anyway?`)) { return false; }
    }
    if (kind === 'fw' && (file.size < 1000000 || file.size > 4194304)) {
      if (!window.confirm(`This firmware file is ${(file.size / 1048576).toFixed(2)} MB, which is outside the normal 1 to 4 MB. It is probably the wrong file. Flash it anyway?`)) { return false; }
    }
    if (this.hashState(kind) === 'mismatch') {
      if (!window.confirm('The SHA-256 of this file does NOT match the value you entered. The download is probably damaged or is not the file you meant. Press Cancel and download it again. Flash it anyway?')) { return false; }
    }
    if (!this.backupDone) {
      if (!window.confirm('You have not downloaded a backup in this session. Settings can be lost if a flash goes wrong. Press Cancel, then use "Download backup", unless you really want to flash without one.')) { return false; }
    }
    return true;
  }
  public async downloadBackupFirst(): Promise<void> { await this.exportBackup(); this.backupDone = true; }
  public reloadNow(): void { window.location.reload(); }

  public askRestart = askBeforeRestart();
  public onAskRestart(v: boolean): void { this.askRestart = v; setAskBeforeRestart(v); }
  // ── settings backup: miner settings (no passwords) plus this browser's Lab data ──
  private static readonly BACKUP_KEYS = [
    'frequency', 'coreVoltage', 'vrFrequency', 'poolMode', 'poolBalance', 'stratumKeep', 'jobInterval', 'stratumDifficulty',
    'pools', 'fans', 'invertFanPolarity', 'pidUseMax', 'hostname', 'mempoolCustom', 'mempoolUrl', 'flipScreen', 'invertScreen',
    'autoScreenOff', 'schedEnabled', 'schedStart', 'schedEnd', 'timezone', 'ntpServer', 'staticIp', 'staticAddr', 'staticMask', 'staticGw', 'staticDns', 'ecoWinEnabled', 'ecoWinStart', 'ecoWinEnd',
    'ecoWinFreq', 'ecoWinVolt', 'screenOffSec', 'quietEnabled', 'quietStart', 'quietEnd', 'quietMax',
    'displayProfile', 'ecoFrequency', 'ecoCoreVoltage', 'ethKeepWifi', 'powerCapW', 'autoTune', 'powerCapWinW', 'powerCapWinStart', 'powerCapWinEnd',
  ];
  private static readonly BACKUP_ALERT_KEYS = ['watchdogEnable', 'blockFoundEnable', 'bestDiffEnable', 'coinbaseVerifyEnable', 'healthEnable', 'heartbeatHours', 'format', 'showBlockFoundScreen'];
  private static readonly BACKUP_INFLUX_KEYS = ['enabled', 'url', 'port', 'bucket', 'org', 'prefix'];
  private static readonly BACKUP_LS = ['cfProfiles', 'cfPrice', 'cfCur', 'cfTariff', 'cfHeatPrice', 'cfPsuRated', 'cfPsuWall', 'cfPsuEff', 'cfInputMaxA', 'cfAskRestart', 'cfPrefs', 'cfNotify', 'cfLabResults', 'cfStanding', 'cfSwarmView'];
  public backupBusy = false;

  public async exportBackup(): Promise<void> {
    this.backupBusy = true;
    try {
      const st: any = await firstValueFrom(this.systemService.getSettingsV2());
      const settings: any = {};
      for (const k of SettingsComponent.BACKUP_KEYS) { if (st[k] !== undefined) { settings[k] = st[k]; } }
      const alerts: any = {};
      try { const a: any = await firstValueFrom(this.systemService.getAlertInfo()); for (const k of SettingsComponent.BACKUP_ALERT_KEYS) { if (a[k] !== undefined) { alerts[k] = a[k]; } } } catch { /* optional */ }
      const influx: any = {};
      try { const i: any = await firstValueFrom(this.systemService.getInfluxInfo()); for (const k of SettingsComponent.BACKUP_INFLUX_KEYS) { if (i[k] !== undefined) { influx[k] = i[k]; } } } catch { /* optional */ }
      const mqtt: any = {};
      try { const m: any = await firstValueFrom(this.systemService.getMqtt()); for (const k of ['enabled', 'uri', 'user', 'topic', 'seconds', 'ha', 'ctl', 'th', 'thTarget', 'thMin', 'thMax']) { if (m[k] !== undefined) { mqtt[k] = m[k]; } } } catch { /* optional */ }
      const browser: any = {};
      for (const k of SettingsComponent.BACKUP_LS) { try { const v = localStorage.getItem(k); if (v !== null) { browser[k] = v; } } catch { /* ignore */ } }
      const doc = { kind: 'nerdqaxe-settings-backup', version: 2, created: new Date().toISOString(), device: st.deviceModel, firmware: st.version, settings, alerts, influx, mqtt, browser,
        reference: { ssid: st.ssid, note: 'Not stored for security, enter again after restoring: Wi-Fi password, pool passwords, alert webhook address, InfluxDB token, MQTT password, one-time-code (OTP) secret.' } };
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fileName('backup', 'json');
      a.click();
      URL.revokeObjectURL(a.href);
      try { localStorage.setItem('cfLastBackup', String(Date.now())); } catch { /* ignore */ }
      this.toastrService.success('Backup downloaded. It holds all settings except secrets: Wi-Fi and pool passwords, the alert webhook address, the InfluxDB token and the one-time-code secret. Keep those somewhere safe yourself.', 'Backup');
    } catch {
      this.toastrService.danger('Could not read the settings from the miner.', 'Backup failed');
    } finally { this.backupBusy = false; }
  }

  public async restoreBackup(ev: Event): Promise<void> {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) { return; }
    this.backupBusy = true;
    try {
      const doc = JSON.parse(await file.text());
      if (doc?.kind !== 'nerdqaxe-settings-backup' || !doc.settings || typeof doc.settings !== 'object') { throw new Error('format'); }
      if (!window.confirm(`Restore settings from ${doc.created || 'this file'}? Frequency, voltage, pools (not passwords), fans, schedules and display settings will be replaced.`)) { return; }
      if (!(await this.cfLab.ensureAuth())) { this.toastrService.danger('The one-time code was not accepted.', 'Restore'); return; }
      const update: any = {};
      for (const k of SettingsComponent.BACKUP_KEYS) { if (doc.settings[k] !== undefined) { update[k] = doc.settings[k]; } }
      if (Array.isArray(update.fans)) { update.fans = update.fans.map((f: any) => { const { label, ...rest } = f; return rest; }); }
      await firstValueFrom(this.systemService.updateSettingsV2('', update));
      if (doc.alerts && typeof doc.alerts === 'object') {
        const au: any = {};
        for (const k of SettingsComponent.BACKUP_ALERT_KEYS) { if (doc.alerts[k] !== undefined) { au[k] = doc.alerts[k]; } }
        if (Object.keys(au).length) { try { await firstValueFrom(this.systemService.updateAlertInfo('', au)); } catch { /* keep going */ } }
      }
      if (doc.influx && typeof doc.influx === 'object') {
        const iu: any = {};
        for (const k of SettingsComponent.BACKUP_INFLUX_KEYS) { if (doc.influx[k] !== undefined) { iu[k] = doc.influx[k]; } }
        if (Object.keys(iu).length) { try { await firstValueFrom(this.systemService.updateInflux('', iu)); } catch { /* keep going */ } }
      }
      if (doc.mqtt && typeof doc.mqtt === 'object') {
        const mu: any = {};
        for (const k of ['enabled', 'uri', 'user', 'topic', 'seconds', 'ha', 'ctl', 'th', 'thTarget', 'thMin', 'thMax']) { if (doc.mqtt[k] !== undefined) { mu[k] = k === 'enabled' || k === 'ha' || k === 'ctl' || k === 'th' ? !!doc.mqtt[k] : doc.mqtt[k]; } }
        if (Object.keys(mu).length) { try { await firstValueFrom(this.systemService.updateMqtt('', mu)); } catch { /* keep going */ } }
      }
      for (const k of SettingsComponent.BACKUP_LS) {
        const v = doc.browser?.[k];
        if (typeof v === 'string') { try { localStorage.setItem(k, v); } catch { /* ignore */ } }
      }
      this.toastrService.success('Settings restored. Restart the miner if a pool or network change should take effect, and reload this page.', 'Restore');
    } catch {
      this.toastrService.danger('That file could not be used, or the miner refused it.', 'Restore failed');
    } finally { this.backupBusy = false; }
  }

  // ── MQTT output (Home Assistant auto-discovery) ──
  public mqtt: any = { enabled: false, uri: '', user: '', hasPassword: false, topic: '', seconds: 30, ha: true, ctl: false, th: false, thTarget: 21, thMin: 30, thMax: 100, connected: 0 };
  public mqttPass = '';
  public mqttLoaded = false;
  public mqttBusy = false;
  public loadMqtt(): void {
    this.systemService.getMqtt().subscribe({
      next: m => { this.mqtt = { ...this.mqtt, ...m, enabled: !!m.enabled, ha: !!m.ha, ctl: !!m.ctl, th: !!m.th }; this.mqttLoaded = true; },
      error: () => { this.mqttLoaded = false; }
    });
  }
  public mqttSet(k: string, ev: Event): void {
    const el = ev.target as HTMLInputElement;
    this.mqtt[k] = el.type === 'checkbox' ? el.checked : (['seconds', 'thTarget', 'thMin', 'thMax'].includes(k) ? Number(el.value) : el.value);
  }
  public saveMqtt(): void {
    const body: any = { enabled: !!this.mqtt.enabled, uri: (this.mqtt.uri || '').trim(), user: this.mqtt.user || '', topic: (this.mqtt.topic || '').trim(), seconds: Math.min(3600, Math.max(5, Number(this.mqtt.seconds) || 30)), ha: !!this.mqtt.ha, ctl: !!this.mqtt.ctl, th: !!this.mqtt.th, thTarget: Math.min(30, Math.max(5, Number(this.mqtt.thTarget) || 21)), thMin: Math.min(300, Math.max(15, Math.round(Number(this.mqtt.thMin) || 30))), thMax: Math.min(300, Math.max(15, Math.round(Number(this.mqtt.thMax) || 100))) };
    if (body.thMin > body.thMax) { this.toastrService.danger('The lowest power must not be above the highest.', 'MQTT'); return; }
    if (this.mqttPass) { body.password = this.mqttPass; }
    this.otpAuth.ensureOtp$('', this.translate.instant('SECURITY.OTP_TITLE'), this.translate.instant('SECURITY.OTP_FW_HINT')).pipe(
      switchMap(({ totp }: EnsureOtpResult) => { this.mqttBusy = true; return this.systemService.updateMqtt('', body, totp); })
    ).subscribe({
      next: () => { this.mqttBusy = false; this.mqttPass = ''; this.toastrService.success('MQTT settings saved. It connects within a few seconds.', 'MQTT'); setTimeout(() => this.loadMqtt(), 6000); },
      error: (e) => { this.mqttBusy = false; this.toastrService.danger(typeof e?.error === 'string' && e.error ? e.error : 'The miner refused the settings. Check the address.', 'MQTT'); }
    });
  }
  public clearMqttPass(): void {
    this.otpAuth.ensureOtp$('', this.translate.instant('SECURITY.OTP_TITLE'), this.translate.instant('SECURITY.OTP_FW_HINT')).pipe(
      switchMap(({ totp }: EnsureOtpResult) => this.systemService.updateMqtt('', { password: '-' }, totp))
    ).subscribe({ next: () => { this.loadMqtt(); this.toastrService.success('Password removed.', 'MQTT'); }, error: () => this.toastrService.danger('Could not clear it.', 'MQTT') });
  }

  public setPref(k: keyof CfPrefs, ev: Event): void { this.cfPrefs.set(k, (ev.target as HTMLInputElement).checked as never); }
  public readonly dashPanels = [
    { id: 'odds', name: 'Block odds' }, { id: 'cost', name: 'Running cost' }, { id: 'health', name: 'Share health' },
    { id: 'chart', name: 'History chart' }, { id: 'pool', name: 'Pool' }, { id: 'power', name: 'Power' },
    { id: 'thermal', name: 'Thermal' }, { id: 'asic', name: 'ASIC' }, { id: 'sys', name: 'Uptime and link' },
  ];
  public setPanel(id: string, ev: Event): void {
    const on = (ev.target as HTMLInputElement).checked;
    const cur = (this.cfPrefs.value.hiddenPanels || []).filter(x => x !== id);
    this.cfPrefs.set('hiddenPanels', on ? cur : [...cur, id]);
  }
  public setPrefInv(k: keyof CfPrefs, ev: Event): void { this.cfPrefs.set(k, !(ev.target as HTMLInputElement).checked as never); }
  public inputMaxA = getInputMaxA();
  public onInputMax(raw: string): void { const n = Number(raw); this.inputMaxA = Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 0; setInputMaxA(this.inputMaxA); }

  public fileInfo: { fw: string; www: string } = { fw: '', www: '' };
  public hashHex: { fw: string; www: string } = { fw: '', www: '' };
  public expectedHash: { fw: string; www: string } = { fw: '', www: '' };
  public setExpectedHash(which: 'fw' | 'www', v: string): void { this.expectedHash[which] = v; }
  /** Compares the file's SHA-256 with the one typed or pasted from the release notes (a full value or the first 16 or more characters). */
  public hashState(which: 'fw' | 'www'): '' | 'wait' | 'match' | 'mismatch' | 'invalid' {
    const want = (this.expectedHash[which] || '').replace(/\s+/g, '').toLowerCase();
    if (!want) { return ''; }
    if (!/^[0-9a-f]{16,64}$/.test(want)) { return 'invalid'; }
    const have = this.hashHex[which];
    if (!have) { return 'wait'; }
    return have.startsWith(want) ? 'match' : 'mismatch';
  }

  /** Show size and SHA-256 so the file can be compared with the one the build published. */
  private hashFile(file: File, which: 'fw' | 'www'): void {
    this.fileInfo[which] = 'Checking file...';
    file.arrayBuffer().then(buf => {
      const hex = sha256Hex(new Uint8Array(buf));
      this.hashHex[which] = hex.toLowerCase();
      this.fileInfo[which] = `${file.name} · ${(file.size / 1048576).toFixed(2)} MB · SHA-256 ${hex}`;
    }).catch(() => { this.fileInfo[which] = ''; });
  }

  public uploadFirmwareFile() {
    if (!this.selectedFirmwareFile) {
      this.toastrService.warning(this.translate.instant('TOAST.NO_FILE_SELECTED'), this.translate.instant('TOAST.WARNING'));
      return;
    }

    if (this.selectedFirmwareFile.name !== this.expectedFileName) {
      this.toastrService.danger(`${this.translate.instant('TOAST.INCORRECT_FILE')}: ${this.expectedFileName}`, this.translate.instant('TOAST.ERROR'));
      return;
    }

    const file = this.selectedFirmwareFile;
    if (!this.preFlashOk('fw', file)) { return; }

    this.otpAuth.ensureOtp$(
      "",
      this.translate.instant('SECURITY.OTP_TITLE'),
      this.translate.instant('SECURITY.OTP_FW_HINT')
    )
      .pipe(
        switchMap(({ totp }: EnsureOtpResult) => {
          this.isFirmwareUploading = true;
          return this.systemService.performOTAUpdate(file, totp)
            .pipe(this.loadingService.lockUIUntilComplete());
        })
      )
      .subscribe({
        next: (event) => {
          if (event?.type === HttpEventType.UploadProgress && event.total) {
            this.firmwareUpdateProgress = Math.round(100 * event.loaded / event.total);
          } else if (event?.type === HttpEventType.Response) {
            this.firmwareUpdateProgress = 100;
            this.toastrService.success(this.translate.instant('TOAST.FIRMWARE_UPDATED'), this.translate.instant('TOAST.SUCCESS'));
            this.flashStep = 'www';
          }
        },
        error: (err) => {
          this.toastrService.danger(`${this.translate.instant('TOAST.UPLOAD_FAILED')}: ${err.message}`, this.translate.instant('TOAST.ERROR'));
          this.isFirmwareUploading = false;
          this.firmwareUpdateProgress = 0;
        },
        complete: () => {
          this.isFirmwareUploading = false;
          setTimeout(() => this.firmwareUpdateProgress = 0, 500);
        }
      });

    this.selectedFirmwareFile = null;
  }


  public onWebsiteFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this.selectedWebsiteFile = input.files[0];
      this.hashFile(this.selectedWebsiteFile, 'www');
    }
  }

  public uploadWebsiteFile() {
    if (!this.selectedWebsiteFile) {
      this.toastrService.warning(this.translate.instant('TOAST.NO_FILE_SELECTED'), this.translate.instant('TOAST.WARNING'));
      return;
    }

    if (this.selectedWebsiteFile.name !== 'www.bin') {
      this.toastrService.danger(`${this.translate.instant('TOAST.INCORRECT_FILE')}: www.bin`, this.translate.instant('TOAST.ERROR'));
      return;
    }
    const file = this.selectedWebsiteFile;
    if (!this.preFlashOk('www', file)) { return; }

    this.otpAuth.ensureOtp$(
      "",
      this.translate.instant('SECURITY.OTP_TITLE'),
      this.translate.instant('SECURITY.OTP_FW_HINT')
    )
      .pipe(
        switchMap(({ totp }: EnsureOtpResult) => {
          this.isWebsiteUploading = true;
          return this.systemService.performWWWOTAUpdate(file, totp)
            .pipe(this.loadingService.lockUIUntilComplete());
        })
      )
      .subscribe({
        next: (event) => {
          if (!event) return;
          if (event.type === HttpEventType.UploadProgress && event.total) {
            this.websiteUpdateProgress = Math.round(100 * event.loaded / event.total);
          } else if (event.type === HttpEventType.Response) {
            this.websiteUpdateProgress = 100;
            this.toastrService.success(this.translate.instant('TOAST.WEBSITE_UPDATED'), this.translate.instant('TOAST.SUCCESS'));
            this.flashStep = 'reload';
            setTimeout(() => window.location.reload(), 1000);
          }
        },
        error: (err) => {
          this.toastrService.danger(`${this.translate.instant('TOAST.UPLOAD_FAILED')}: ${err.message}`, this.translate.instant('TOAST.ERROR'));
          this.isWebsiteUploading = false;
          this.websiteUpdateProgress = 0;
        },
        complete: () => {
          this.isWebsiteUploading = false;
          setTimeout(() => this.websiteUpdateProgress = 0, 500);
        }
      });


    this.selectedWebsiteFile = null;
  }


  /**
   * Update version status based on current and latest versions
   */
  private updateVersionStatus() {
    if (this.currentVersion && this.latestStableRelease) {
      this.updateStatus = this.githubUpdateService.getUpdateStatus(
        this.currentVersion,
        this.latestStableRelease
      );
      this.versionComparison = this.githubUpdateService.getVersionComparison(
        this.currentVersion,
        this.latestStableRelease
      );
    }
    this.updateSelectedReleaseDeps();
  }

  /** Refresh filename + changelog for the selected release */
  private updateSelectedReleaseDeps() {
    if (!this.selectedRelease) {
      this.expectedFactoryFilename = '';
      return;
    }
    this.expectedFactoryFilename = this.buildFactoryNameFor(this.selectedRelease);

    // Refresh changelog if panel is open
    if (this.showChangelog) {
      this.changelog = this.githubUpdateService.getChangelog(this.selectedRelease);
    }
  }


  /**
   * Get status badge color based on update status
   */
  public getStatusBadgeColor(): string {
    switch (this.updateStatus) {
      case UpdateStatus.UP_TO_DATE:
        return 'success';
      case UpdateStatus.UPDATE_AVAILABLE:
        return 'warning';
      case UpdateStatus.OUTDATED:
        return 'danger';
      default:
        return 'basic';
    }
  }

  /**
   * Get translation key for status badge
   * Converts 'up-to-date' to 'UPDATE.STATUS_UP_TO_DATE'
   */
  public getStatusTranslationKey(): string {
    const statusKey = this.updateStatus.toUpperCase().replace(/-/g, '_');
    return `UPDATE.STATUS_${statusKey}`;
  }

  /** Label for dropdown: "vX.Y.Z (latest)" for the newest item */
  public getReleaseLabel(r: GithubRelease, idx: number): string {
    return r.isLatest ? `${r.tag_name} (latest)` : r.tag_name;
  }

  /**
   * Toggle changelog visibility
   */
  public toggleChangelog() {
    this.showChangelog = !this.showChangelog;

    if (this.showChangelog && this.selectedRelease) {
      this.changelog = this.githubUpdateService.getChangelog(this.selectedRelease);
    }
  }

  /**
   * Direct update from GitHub via backend proxy
   */
  public directUpdateFromGithub() {
    if (!this.selectedRelease) {
      this.toastrService.warning(this.translate.instant('TOAST.NO_RELEASE_INFO'), this.translate.instant('TOAST.WARNING'));
      return;
    }

    const filename = this.expectedFactoryFilename;
    console.log('Looking for file:', filename);
    console.log('Device model:', this.deviceModel);
    //console.log('Available assets:', this.selectedRelease?.assets?.map(a => a.name) ?? []);
    const asset = this.githubUpdateService.findAsset(this.selectedRelease, filename);
    if (!asset) {
      this.toastrService.danger(`File "${filename}" not found.`, 'Error', { duration: 10000 });
      return;
    }

    const assetUrl = asset.browser_download_url;

    this.otpAuth.ensureOtp$(
      "",
      this.translate.instant('SECURITY.OTP_TITLE'),
      this.translate.instant('SECURITY.OTP_FW_HINT')
    )
      .pipe(
        switchMap(({ totp }: EnsureOtpResult) => {
          // reset UI states
          this.otaProgress = 0;
          this.isOneClickUpdate = true;
          this.firmwareUpdateProgress = 0;

          // kick the backend update
          const keepConfig = this.keepConfigCtrl.value ?? true;
          return this.systemService.performGithubOTAUpdate(assetUrl, keepConfig, totp);
        })
      )
      .subscribe({
        next: () => {
          this.startUpdatePolling();
        },
        error: (err) => {
          this.toastrService.danger(`${this.translate.instant('TOAST.UPDATE_FAILED')}: ${err.message || err.error}`, this.translate.instant('TOAST.ERROR'));
          this.isOneClickUpdate = false;
        }
      });
  }

  private startUpdatePolling() {
    this.stopUpdatePolling();
    this.sawRebooting = false;

    this.updateStatusSub = interval(1000)
      .pipe(
        // Poll OTA status every second
        switchMap(() => this.systemService.getGithubOTAStatus()),
        tap((status: IUpdateStatus) => {
          // Update UI state
          this.otaProgress = status.progress;
          this.currentStep = `UPDATE.STEP_${status.step.toUpperCase()}`;
          //console.log('Update status:', status);

          // check if device finished updating and only fire the success toast a single time
          if (status.step === 'rebooting' && !this.sawRebooting) {
            this.sawRebooting = true;
            this.toastrService.success(this.translate.instant('TOAST.FIRMWARE_UPDATED'), this.translate.instant('TOAST.SUCCESS'));
            this.startRebootCheck();
          }
        })
      )
      .subscribe({
        error: (err) => {
          // ignore errors
        }
      });
  }

  // we can resume the update progress status on a page reload because
  // the OTA update is not done in HTTP server context anymore! 😍
  private checkUpdateStatus() {
    // Single-shot status fetch
    this.systemService.getGithubOTAStatus()
      .pipe(take(1))
      .subscribe({
        next: (status: IUpdateStatus) => {
          // If update is ongoing, (re)start polling
          if (status.pending || status.running) {
            this.isOneClickUpdate = true;
            this.otaProgress = status.progress;
            this.currentStep = `UPDATE.STEP_${status.step.toUpperCase()}`;
            this.startUpdatePolling();
          }
        },
      });
  }

  private stopUpdatePolling() {
    if (this.updateStatusSub) {
      this.updateStatusSub.unsubscribe();
      this.updateStatusSub = undefined;
    }
  }

  /**
   * Get filtered assets (only matching factory firmware)
   */
  public getFilteredAssets(): any[] {
    return this.latestStableRelease?.assets?.filter(asset =>
      asset.name === this.expectedFactoryFilename
    ) ?? [];
  }

  // settings.component.ts
  public onSelectReleaseId(id: number) {
    this.releases$.pipe(take(1)).subscribe(list => {
      const sel = list.find(r => r.id === id);
      if (sel) {
        this.selectedRelease = sel;
        this.updateSelectedReleaseDeps();
      }
    });
  }

  // settings.component.ts
  public trackRelease = (_: number, r: GithubRelease) => r.id;

  // Helper to build expected factory filename for a given release
  private buildFactoryNameFor(release: GithubRelease): string {
    return `esp-miner-factory-${this.normalizedModel}-${release.tag_name}.bin`;
  }

  public getAppVersion() {
    return getAppVersion();
  }

}
