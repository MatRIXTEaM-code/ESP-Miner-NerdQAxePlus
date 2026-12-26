#include <string.h>

#include "esp_attr.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_ota_ops.h"
#include "esp_task_wdt.h"
#include "mbedtls/platform.h"
#include "nvs_flash.h"

#include "apis_task.h"
#include "asic_jobs.h"
#include "asic_result_task.h"
#include "boards/board.h"
#include "boards/nerdaxe.h"
#include "boards/nerdaxegamma.h"
#include "boards/nerdaxegaia.h"
#include "boards/nerdeko.h"
#include "boards/nerdhaxegamma.h"
#include "boards/nerdoctaxegamma.h"
#include "boards/nerdoctaxeplus.h"
#include "boards/nerdqaxeplus.h"
#include "boards/nerdqaxeplus2.h"
#include "boards/nerdqx.h"
#include "boards/q1370.h"
#include "boards/q1373.h"
#include "create_jobs_task.h"
#include "discord.h"
#include "global_state.h"
#include "hashrate_monitor_task.h"
#include "history.h"
#include "http_server.h"
#include "influx_task.h"
#include "schedule_task.h"
#include "tasks/autotune_task.h"
#include "tasks/improv_task.h"
#include "alert_monitor_task.h"
#include "lifetime_task.h"
#include "events.h"
#include "daily_log.h"
#include "change_journal.h"
#include "tasks/mqtt_task.h"
#include "safe_mode.h"
#include "esp_attr.h"
#include "esp_timer.h"
#include "diagnostics.h"
#include "macros.h"
#include "main.h"
#include "nvs_config.h"
#include "otp/otp.h"
#include "ping_task.h"
#include "serial.h"
#include "stratum/stratum_manager_fallback.h"
#include "stratum/stratum_manager_dual_pool.h"
#include "system.h"
#include "wifi_health.h"
#include "can_task.h"
#include "can_slave_task.h"
#include "can_master_task.h"
#include "guards.h"
#include "utils.h"
#include "network/connect.h"
#include "network/mdns_service.h"
#include "network/network_manager.h"

#define STRATUM_WATCHDOG_TIMEOUT_SECONDS 3600

System SYSTEM_MODULE;

PowerManagementTask POWER_MANAGEMENT_MODULE;
HashrateMonitor HASHRATE_MONITOR;

StratumManager *STRATUM_MANAGER = nullptr;
APIsFetcher APIs_FETCHER;
FactoryOTAUpdate FACTORY_OTA_UPDATER;

DiscordAlerter discordAlerter;

AsicJobs asicJobs;
EXT_RAM_BSS_ATTR AsicJobs slaveAsicJobs[CAN_SLAVE_MAX];

OTP otp;
SNTP sntp;

NetworkManager NETWORK;

static const char *TAG = "nerd*axe";

#ifndef CONFIG_SPIRAM
#error "firmware will not work without psram"
#endif

uint64_t now_ms()
{
    struct timeval tv;
    gettimeofday(&tv, nullptr);
    // Combine seconds + microseconds → milliseconds
    return (uint64_t) tv.tv_sec * 1000ULL + tv.tv_usec / 1000ULL;
}

uint32_t now()
{
    return (uint32_t) (now_ms() / 1000ull);
}

bool is_time_synced(void)
{
    return (sntp.isTimeSynced() && now() >= 1609459200);
}

static void request_stratum_reconnect()
{
    if (!STRATUM_MANAGER) {
        return;
    }
    STRATUM_MANAGER->reconnectAll();
}

// Reconnect when preferred route changes (ETH<->WiFi) or when ETH becomes available
static void on_preferred_changed()
{
    ESP_LOGW(TAG, "Network preferred route changed -> request stratum reconnect");
    if (NETWORK.hasEthIp()) {
        SYSTEM_MODULE.setWifiStatus("LAN Connected!");
    } else if (NETWORK.hasWifiIp()) {
        SYSTEM_MODULE.setWifiStatus("WiFi Connected!");
    }
    request_stratum_reconnect();
}

// Bring up the W5500 if the board has ethernet. Called before and after initBoard();
// it is set up (or attempted) only once.
static void initEthernet(Board *board)
{
    static bool s_started = false;
    if (s_started || !board->hasEthernet()) {
        return;
    }
    s_started = true;

    const EthPins *ep = board->getEthPins();
    if (ep) {
        NETWORK.setEthPins(ep->sclk, ep->mosi, ep->miso, ep->cs, ep->rst, ep->irq);
    }
    NETWORK.earlyEthSpiInit();
}

static void setup_network(bool hasEth)
{
    char *wifi_ssid = Config::getWifiSSID();
    char *wifi_pass = Config::getWifiPass();
    char *hostname  = Config::getHostname();

    MemoryGuard gSsid(wifi_ssid);
    MemoryGuard gWifiPass(wifi_pass);
    MemoryGuard gHostname(hostname);

    SYSTEM_MODULE.setSsid(wifi_ssid);

    {
        char *ssid2 = Config::getWifiSSID2();
        char *pass2 = Config::getWifiPass2();
        MemoryGuard gSsid2(ssid2);
        MemoryGuard gPass2(pass2);
        wifi_set_backup(ssid2, pass2);
    }

    if (Config::isStaticIp()) {
        char *sip = Config::getStaticIpAddr();
        char *smask = Config::getStaticIpMask();
        char *sgw = Config::getStaticIpGw();
        char *sdns = Config::getStaticIpDns();
        MemoryGuard gSip(sip);
        MemoryGuard gSmask(smask);
        MemoryGuard gSgw(sgw);
        MemoryGuard gSdns(sdns);
        if (!wifi_set_static_ip(sip, smask, sgw, sdns)) {
            ESP_LOGW(TAG, "fixed address settings are not valid, using DHCP");
        }
    }

    NETWORK.setHookPreferredChanged(on_preferred_changed);

    ESP_ERROR_CHECK(NETWORK.start(wifi_ssid, wifi_pass, hostname, hasEth));

    // REST server for AP fallback/config (and also reachable via LAN/WiFi)
    start_rest_server(NULL);

    // Wait until ANY interface has an IP
    for (;;) {
        EventBits_t bits = NETWORK.waitAnyIpMs(pdMS_TO_TICKS(30000));

        if (bits != 0) {
            if (NETWORK.hasEthIp()) {
                ESP_LOGI(TAG, "Network up via ETH (preferred)");
                SYSTEM_MODULE.setWifiStatus("LAN Connected!");
            } else {
                ESP_LOGI(TAG, "Network up via WiFi");
                SYSTEM_MODULE.setWifiStatus("WiFi Connected!");
            }
            mdns_service_start(hostname, SYSTEM_MODULE.getBoard());
            return;
        }

        ESP_LOGI(TAG, "Waiting for network IP... (AP is available for config)");
    }
}

// Function to configure the Task Watchdog Timer (TWDT)
void initWatchdog()
{
    // Initialize the Task Watchdog Timer configuration
    esp_task_wdt_config_t wdt_config = {
        .timeout_ms = STRATUM_WATCHDOG_TIMEOUT_SECONDS * 1000, // Convert seconds to milliseconds
        .idle_core_mask = 0,                                   // No specific core
        .trigger_panic = true                                  // Enable panic on timeout
    };

    // Initialize the Task Watchdog Timer with the configuration
    esp_err_t result = esp_task_wdt_init(&wdt_config);
    if (result != ESP_OK) {
        ESP_LOGE(TAG, "Failed to initialize watchdog: %d\n", result);
    }
}

StratumManager* newStratumManager() {
    int mode = (int) Config::getPoolMode();
    switch (mode) {
    case 0:
        return new StratumManagerFallback();
    case 1:
        return new StratumManagerDualPool();
    default:
        ESP_LOGE(TAG, "invalid pool mode %d", (int) mode);
        return nullptr;
    }
}

// Custom calloc function that allocates from PSRAM
void *psram_calloc(size_t num, size_t size)
{
    void *ptr = CALLOC(num, size);
    if (!ptr) {
        ESP_LOGE(TAG, "PSRAM allocation failed! Falling back to internal RAM.");
        ptr = heap_caps_calloc(num, size, MALLOC_CAP_DEFAULT);
    }
    return ptr;
}

void free_psram(void *ptr)
{
    heap_caps_free(ptr);
}

#if 0
const UBaseType_t max_tasks = 30;
TaskStatus_t task_list[max_tasks];

void monitor_all_task_watermarks() {
    UBaseType_t count = uxTaskGetSystemState(task_list, max_tasks, NULL);

    for (int i = 0; i < count; ++i) {
        ESP_LOGW("TASK_MON", "Task '%s': watermark = %lu words",
            task_list[i].pcTaskName,
            task_list[i].usStackHighWaterMark);

    }
}
#endif


bool g_safe_mode = false;

// With rollback enabled, a new firmware stays "pending" until it has run 60 s without a reset.
// A build that crashes on boot is then replaced by the previous one by the bootloader.
// Not confirmed in safe mode, so a build that keeps crashing is never kept.
static void ota_confirm_task(void *)
{
    vTaskDelay(pdMS_TO_TICKS(60 * 1000));
    if (esp_ota_mark_app_valid_cancel_rollback() == ESP_OK) {
        ESP_LOGI("ota", "firmware confirmed");
    }
    vTaskDelete(NULL);
}
// survives a software/panic reset, but not a power cycle (then the magic is wrong)
static RTC_NOINIT_ATTR uint32_t s_crashMagic;
static RTC_NOINIT_ATTR uint32_t s_crashStreak;
#define CRASH_MAGIC 0xC0FFEE11u

static void crash_streak_clear(void *)
{
    if (!g_safe_mode) {
        s_crashStreak = 0;
    }
}

static void crash_guard_init()
{
    esp_reset_reason_t r = esp_reset_reason();
    if (s_crashMagic != CRASH_MAGIC) {
        s_crashMagic = CRASH_MAGIC;
        s_crashStreak = 0;
    }
    bool crashed = (r == ESP_RST_PANIC || r == ESP_RST_INT_WDT || r == ESP_RST_TASK_WDT || r == ESP_RST_WDT || r == ESP_RST_BROWNOUT);
    s_crashStreak = crashed ? s_crashStreak + 1 : (r == ESP_RST_POWERON ? 0 : s_crashStreak);
    g_safe_mode = s_crashStreak >= 3;
    if (g_safe_mode) {
        ESP_LOGE(TAG, "SAFE MODE: %u crashes in a row, optional features are off until a power cycle", (unsigned) s_crashStreak);
    }
    // a boot that stays up for 3 minutes counts as healthy
    static esp_timer_handle_t t;
    esp_timer_create_args_t a = {};
    a.callback = crash_streak_clear;
    a.name = "crash_clear";
    if (esp_timer_create(&a, &t) == ESP_OK) {
        esp_timer_start_once(t, 180ULL * 1000000ULL);
    }
}

extern "C" void app_main(void)
{
    initWatchdog();

    // use PSRAM because TLS costs a lot of internal RAM
    mbedtls_platform_set_calloc_free(psram_calloc, free_psram);

    ESP_LOGI(TAG, "Welcome to the Nerd*Axe - hack the planet!");
    ESP_ERROR_CHECK(nvs_flash_init());
    crash_guard_init();
    if (!g_safe_mode) {
        events_init();
        daily_log_init();
        journal_init();
    }

    // shows and saves last reset reason
    esp_reset_reason_t reason = SYSTEM_MODULE.showLastResetReason();
    diag_boot(reason);
    diag_start();

    // migrate config
    Config::migrate_config();

    // After repeated crashes, go back to the frequency/voltage that last ran 24 hours without trouble.
    if (g_safe_mode) {
        uint16_t lf = Config::getLkgFreq(), lv = Config::getLkgVolt();
        if (lf > 0 && lv > 0 && (lf != Config::getAsicFrequency(0) || lv != Config::getAsicVoltage(0))) {
            ESP_LOGW(TAG, "safe mode: restoring last-known-good %u MHz / %u mV", lf, lv);
            Config::setAsicFrequency(lf);
            Config::setAsicVoltage(lv);
        }
    }

    esp_err_t err = gpio_install_isr_service(0);
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        ESP_LOGE(TAG, "gpio_install_isr_service failed: %s", esp_err_to_name(err));
    }

    ESP_ERROR_CHECK(esp_netif_init());

    err = esp_event_loop_create_default();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        ESP_ERROR_CHECK(err);
    }

#ifdef NERDQAXEPLUS
    Board *board = new NerdQaxePlus();
#endif
#ifdef NERDQAXEPLUS2
    Board *board = new NerdQaxePlus2();
#endif
#ifdef NERDOCTAXEPLUS
    Board *board = new NerdOctaxePlus();
#endif
#ifdef NERDAXE
    Board *board = new NerdAxe();
#endif
#ifdef NERDOCTAXEGAMMA
    Board *board = new NerdOctaxeGamma();
#endif
#ifdef NERDAXEGAMMA
    Board *board = new NerdaxeGamma();
#endif
#ifdef NERDAXEGAIA
    Board *board = new NerdaxeGaia();
#endif
#ifdef NERDHAXEGAMMA
    Board *board = new NerdHaxeGamma();
#endif
#ifdef NERDEKO
    Board *board = new NerdEko();
#endif
#ifdef NERDQX
    Board *board = new NerdQX();
#endif
#ifdef Q1370
    Board *board = new Q1370B();
#endif
#ifdef Q1373
    Board *board = new Q1373B();
#endif

    // initialize everything non-asic-specific like
    // fan and serial and load settings from nvs
    // on-board W5500 (Q1370/Q1373) or HAT detected in the constructor (NerdAxeGaia)
    initEthernet(board);

    board->loadSettings();
    board->initBoard();

    // pluggable W5500 HATs that can only be detected once the board is up (NerdQAxe
    // family: I2C and the temp mux on shared pins are known). Still before the display init,
    // the W5500 has to be set up before the LCD.
    board->detectEthernet();
    initEthernet(board);


    SYSTEM_MODULE.setBoard(board);

    size_t total_psram = esp_psram_get_size();
    ESP_LOGI(TAG, "PSRAM found with %dMB", total_psram / (1024 * 1024));
    ESP_LOGI(TAG, "Found Device Model: %s", board->getDeviceModel());
    ESP_LOGI(TAG, "Found Board Version: %d", board->getVersion());

    uint64_t best_diff = Config::getBestDiff();
    bool should_self_test = Config::isSelfTestEnabled();
    if (should_self_test && !best_diff) {
        board->selfTest();
        vTaskDelay(pdMS_TO_TICKS(60 * 60 * 1000));
    }

    const bool canSlave = board->isCanSlave();

    if (canSlave) {
        // ----------------------------------------------------------------
        // CAN Slave mode: no network, no stratum, no HTTP server.
        // Receives raw ASIC jobs from master via CAN, forwards to ASICs,
        // returns nonces via CAN.
        // ----------------------------------------------------------------
        ESP_LOGI(TAG, "CAN Slave mode");

        SYSTEM_MODULE.init();
        SYSTEM_MODULE.initDisplay();

        xTaskCreatePSRAM(SYSTEM_MODULE.taskWrapper, "SYSTEM_task", 4096, &SYSTEM_MODULE, 3, NULL);
        xTaskCreatePSRAM(POWER_MANAGEMENT_MODULE.taskWrapper, "power mangement", 8192, (void *) &POWER_MANAGEMENT_MODULE, 10, NULL);
        SYSTEM_MODULE.setStartupDone();

        can_init(board->getCanTxPin(), board->getCanRxPin());

        POWER_MANAGEMENT_MODULE.lock();
        if (!board->initAsics()) {
            ESP_LOGE(TAG, "error initializing board %s", board->getDeviceModel());
        }
        POWER_MANAGEMENT_MODULE.unlock();

        xTaskCreatePSRAM(can_slave_task, "can slave", 4096, NULL, 10, NULL);
        xTaskCreatePSRAM(can_slave_result_task, "can result", 4096, NULL, 10, NULL);
        xTaskCreatePSRAM(can_slave_telemetry_task, "can telem", 4096, NULL, 5, NULL);

        if (board->hasHashrateCounter()) {
            HASHRATE_MONITOR.start(board, board->getAsics());
        }

    } else {
        // ----------------------------------------------------------------
        // Master mode: full stack — network, stratum, HTTP, CAN sender.
        // ----------------------------------------------------------------
        STRATUM_MANAGER = newStratumManager();

        if (!STRATUM_MANAGER) {
            ESP_LOGE(TAG, "stratumManager is null! main task suspended.");
            vTaskSuspend(NULL);
        }

        STRATUM_MANAGER->loadSettings();

        SYSTEM_MODULE.init();
        SYSTEM_MODULE.initDisplay();

        // Start display-driving tasks BEFORE setup_network() so the display can show
        // the Portal screen when there is no network. setup_network() blocks forever
        // when neither WiFi nor LAN is available, so the SYSTEM_task must be running
        // beforehand — otherwise portalScreen() is never called and the display stays
        // on a blank (white) screen.
        xTaskCreatePSRAM(SYSTEM_MODULE.taskWrapper, "SYSTEM_task", 4096, &SYSTEM_MODULE, 3, NULL);
        xTaskCreatePSRAM(POWER_MANAGEMENT_MODULE.taskWrapper, "power mangement", 8192, (void *) &POWER_MANAGEMENT_MODULE, 10, NULL);
        SYSTEM_MODULE.setStartupDone();

        setup_network(board->hasEthernet());

        // when a username is configured we will continue with startup and start mining
        char *username = Config::cfgGetStrAlloc(NVS_CONFIG_STRATUM_USER, "");
        MemoryGuard gUsername(username);
        if (username && username[0] != '\0') {
            // wifi is connected, switch the AP off (no-op if already done by NetworkManager)
            NETWORK.shutdownApOnce();

            // start the discord alerter early
            discordAlerter.start();

            // initialize OTP
            if (!otp.init()) {
                ESP_LOGE(TAG, "error init otp");
            }

            // start SNTP
            sntp.start();

            // we only use alerting if we are in a normal operating mode
            if (reason == ESP_RST_TASK_WDT || (reason == ESP_RST_SW && diag_last_restart_cause() == DIAG_CAUSE_STALL)) {
                discordAlerter.sendWatchdogAlert();
            }

            // and continue with initialization
            POWER_MANAGEMENT_MODULE.lock();
            if (!board->initAsics()) {
                ESP_LOGE(TAG, "error initializing board %s", board->getDeviceModel());
            }
            POWER_MANAGEMENT_MODULE.unlock();

            xTaskCreatePSRAM(create_jobs_task, "stratum miner", 8192, NULL, 10, NULL);
            xTaskCreatePSRAM(ASIC_result_task, "asic result", 8192, NULL, 15, NULL);
            xTaskCreatePSRAM(influx_task, "influx", 8192, NULL, 1, NULL);
            xTaskCreatePSRAM(schedule_task, "schedule", 4096, NULL, 1, NULL);
            if (!g_safe_mode) { xTaskCreatePSRAM(autotune_task, "autotune", 4096, NULL, 1, NULL); }
            if (!g_safe_mode) { xTaskCreatePSRAM(improv_task, "improv", 4096, NULL, 1, NULL); }
            if (!g_safe_mode) { xTaskCreate(ota_confirm_task, "ota ok", 3072, NULL, 1, NULL); }
            if (!g_safe_mode) {
                xTaskCreatePSRAM(alert_monitor_task, "alert_mon", 6144, NULL, 1, NULL);
                xTaskCreatePSRAM(lifetime_task, "lifetime", 4096, NULL, 1, NULL);
                xTaskCreatePSRAM(mqtt_task, "mqtt_pub", 6144, NULL, 1, NULL);
            }
            xTaskCreatePSRAM(APIs_FETCHER.taskWrapper, "apis ticker", 8192, (void *) &APIs_FETCHER, 5, NULL);
            xTaskCreatePSRAM(wifi_monitor_task, "wifi monitor", 4096, NULL, 1, NULL);
            // only with CAN hardware: on the NerdQAxe family the CAN pins are shared
            // with the ethernet HAT
            if (Config::isCanEnabled() && board->hasCanExtension()) {
                can_init(board->getCanTxPin(), board->getCanRxPin());
                xTaskCreate(can_master_task, "can master", 4096, NULL, 5, NULL);
            }
            // OTA writes SPI flash which disables cache — must NOT run on PSRAM stack
            xTaskCreate(FACTORY_OTA_UPDATER.taskWrapper, "ota updater", 8192, (void *) &FACTORY_OTA_UPDATER, 1, NULL);
            xTaskCreatePSRAM(StratumManager::taskWrapper, "stratum manager", 8192, (void *) STRATUM_MANAGER, 5, NULL);

            if (board->hasHashrateCounter()) {
                HASHRATE_MONITOR.start(board, board->getAsics());
            }
        }
    }

    // char* taskList = (char*) malloc(8192);
    while (1) {
        vTaskDelay(pdMS_TO_TICKS(10000));

        if (POWER_MANAGEMENT_MODULE.isShutdown()) {
            // not needed, we deregister the WDT in the stratumtask on shutdown
            //esp_task_wdt_deinit();
            ESP_LOGW(TAG, "suspended");
            vTaskSuspend(NULL);
        }

        size_t free_internal_heap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);

        if (free_internal_heap < 10000) {
            ESP_LOGW(TAG, "*** WARNING *** Free internal heap: %d bytes", free_internal_heap);
        }
        // monitor_all_task_watermarks();
    }
}

void MINER_set_wifi_status(wifi_status_t status, uint16_t retry_count)
{
    if (NETWORK.hasEthIp()) {
        return;
    }

    switch (status) {
    case WIFI_CONNECTED: {
        SYSTEM_MODULE.setWifiStatus("Connected!");
        break;
    }
    case WIFI_RETRYING: {
        char buf[20];
        snprintf(buf, sizeof(buf), "Retrying: %d", retry_count);
        SYSTEM_MODULE.setWifiStatus(buf);
        break;
    }
    case WIFI_CONNECT_FAILED: {
        SYSTEM_MODULE.setWifiStatus("Connect Failed!");
        break;
    }
    case WIFI_DISCONNECTED:
    case WIFI_CONNECTING:
    case WIFI_DISCONNECTING: {
        // NOP
        break;
    }
    }
}

void MINER_set_ap_status(bool state) {
    SYSTEM_MODULE.setAPState(state);
}
