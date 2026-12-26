#include "events.h"
#include "change_journal.h"
#include "esp_timer.h"
#include "handler_v2_settings.h"

#include <math.h>
#include <string.h>
#include "esp_ota_ops.h"
#include "esp_http_server.h"
#include "esp_log.h"

#include "ArduinoJson.h"
#include "psram_allocator.h"
#include "global_state.h"
#include "nvs_config.h"
#include "http_cors.h"
#include "http_utils.h"
#include "macros.h"
#include "network_manager.h"
#include "connect.h"
#include "sntp.h"

extern SNTP sntp;

static const char *TAG = "http_v2_settings";

esp_err_t GET_V2_settings(httpd_req_t *req)
{
    ConGuard g(http_server, req);

    if (is_network_allowed(req) != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_401_UNAUTHORIZED, "Unauthorized");
    }

    httpd_resp_set_type(req, "application/json");
    if (set_cors_headers(req) != ESP_OK) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }

    Board* board = SYSTEM_MODULE.getBoard();

    PSRAMAllocator allocator;
    JsonDocument doc(&allocator);

    // --- device identity ---
    doc["asicModel"]   = board->getAsicModel();
    doc["deviceModel"] = board->getDeviceModel();
    doc["version"]     = esp_app_get_description()->version;
    doc["otp"]         = Config::isOTPEnabled();
    doc["apActive"]    = NETWORK.isApActive();

    // --- can ---
    {
        JsonObject can = doc["can"].to<JsonObject>();
        can["hasExtension"] = board->hasCanExtension();
        can["enabled"]      = Config::isCanEnabled();
    }

    // --- asic settings (current + defaults + options merged from /asic endpoint) ---
    doc["frequency"]        = board->getAsicFrequency();
    doc["coreVoltage"]      = board->getAsicVoltageMillis();
    doc["vrFrequency"]      = board->getVrFrequency();
    doc["defaultFrequency"] = board->getDefaultAsicFrequency();
    doc["defaultCoreVoltage"] = board->getDefaultAsicVoltageMillis();
    doc["defaultVrFrequency"] = board->getDefaultVrFrequency();
    doc["ecoFrequency"]     = board->getEcoAsicFrequency();
    doc["ecoCoreVoltage"]   = board->getEcoAsicVoltageMillis();
    doc["absMinCoreVoltage"] = board->getAbsMinAsicVoltageMillis();
    doc["absMaxCoreVoltage"] = board->getAbsMaxAsicVoltageMillis();
    {
        JsonArray arr = doc["frequencyOptions"].to<JsonArray>();
        for (uint32_t f : board->getFrequencyOptions()) arr.add(f);
    }
    {
        JsonArray arr = doc["voltageOptions"].to<JsonArray>();
        for (uint32_t v : board->getVoltageOptions()) arr.add(v);
    }

    // --- stratum / pools ---
    doc["poolMode"]        = Config::getPoolMode();
    doc["poolBalance"]     = Config::getPoolBalance();
    doc["stratumKeep"]    = Config::isStratumKeepaliveEnabled() ? 1 : 0;
    doc["jobInterval"]     = board->getAsicJobIntervalMs();
    doc["stratumDifficulty"] = Config::getStratumDifficulty();
    {
        JsonArray pools = doc["pools"].to<JsonArray>();

        // Pool 0 — primary
        {
            JsonObject pool = pools.add<JsonObject>();
            char *url  = Config::getStratumURL();
            char *user = Config::getStratumUser();
            pool["url"]              = url; 
            pool["port"]             = Config::getStratumPortNumber();
            pool["user"]             = user;
            pool["enonceSubscribe"]  = Config::isStratumEnonceSubscribe();
            pool["tls"]              = Config::isStratumTLS();
            pool["protocol"]         = Config::getStratumProtocol();
            char *sv2 = Config::getSV2AuthorityPubkey();
            pool["sv2AuthorityPubkey"] = sv2;
            safe_free(sv2);
            pool["sv2ChannelType"]   = Config::getSV2ChannelType();
            pool["sv2RequireAuth"]   = Config::isSV2RequireAuth();
            pool["coinbaseVerifyMode"]  = Config::getCoinbaseVerifyMode(0);
            pool["coinbaseMaxFee"]      = Config::getCoinbaseMaxFee(0) / 10.0f;
            pool["coinbaseVerifyForce"] = Config::getCoinbaseVerifyForce(0);
            free(url);
            free(user);
        }

        // Pool 1 — fallback
        {
            JsonObject pool = pools.add<JsonObject>();
            char *url  = Config::getStratumFallbackURL();
            char *user = Config::getStratumFallbackUser();
            pool["url"]              = url;
            pool["port"]             = Config::getStratumFallbackPortNumber();
            pool["user"]             = user;
            pool["enonceSubscribe"]  = Config::isStratumFallbackEnonceSubscribe();
            pool["tls"]              = Config::isStratumFallbackTLS();
            pool["protocol"]         = Config::getFallbackStratumProtocol();
            char *sv2 = Config::getFallbackSV2AuthorityPubkey();
            pool["sv2AuthorityPubkey"] = sv2;
            safe_free(sv2);
            pool["sv2ChannelType"]   = Config::getFallbackSV2ChannelType();
            pool["sv2RequireAuth"]   = Config::isFallbackSV2RequireAuth();
            pool["coinbaseVerifyMode"]  = Config::getCoinbaseVerifyMode(1);
            pool["coinbaseMaxFee"]      = Config::getCoinbaseMaxFee(1) / 10.0f;
            pool["coinbaseVerifyForce"] = Config::getCoinbaseVerifyForce(1);
            free(url);
            free(user);
        }
    }

    // --- fans ---
    {
        JsonArray fans = doc["fans"].to<JsonArray>();
        int numFans = board->getNumFans();
        for (int ch = 0; ch < numFans; ch++) {
            PidSettings* fanPid = board->getPidSettings(ch);
            JsonObject fan = fans.add<JsonObject>();
            fan["label"]       = board->getFanLabel(ch);
            fan["mode"]        = board->getFanMode(ch);
            fan["manualSpeed"] = Config::getFanManualSpeed(ch);
            fan["overheatTemp"] = Config::getFanOverheatTemp(ch);
            JsonObject pid_obj = fan["pid"].to<JsonObject>();
            pid_obj["targetTemp"] = board->isPIDAvailable() ? (int) fanPid->targetTemp : -1;
            pid_obj["p"]          = (float) fanPid->p / 100.0f;
            pid_obj["i"]          = (float) fanPid->i / 100.0f;
            pid_obj["d"]          = (float) fanPid->d / 100.0f;
        }
    }
    doc["invertFanPolarity"] = board->isInvertFanPolarityEnabled() ? 1 : 0;
#if defined(NERDAXE) || defined(NERDAXEGAMMA)
    doc["pidUseMax"]         = Config::isFanPidUseMax();
#endif

    // --- network ---
    {
        char *hostname = Config::getHostname();
        char *ssid     = Config::getWifiSSID();
        doc["hostname"] = hostname;
        doc["ssid"]     = ssid;
        char *ssid2 = Config::getWifiSSID2();
        doc["ssid2"]    = ssid2;
        free(ssid2);
        doc["poolWatchdog"]    = Config::isPoolWatchdog();
        doc["poolWatchdogMin"] = Config::getPoolWatchdogMin();
        doc["thermalStep"]     = Config::isThermalStep();
        doc["revertGuard"]     = Config::isRevertGuard();
        doc["revertGuardLimit"] = Config::getRevertGuardLimit10() / 10.0;
        free(hostname);
        free(ssid);
    }

    // --- mining schedule ---
    doc["schedEnabled"] = Config::isScheduleEnabled() ? 1 : 0;
    doc["schedStart"]   = Config::getScheduleStart();
    doc["schedEnd"]     = Config::getScheduleEnd();
    doc["powerCapW"]     = Config::getPowerCap();
    doc["autoTune"]      = Config::isAutoTune() ? 1 : 0;
    doc["powerCapWinW"]  = Config::getPowerCapWinW();
    doc["powerCapWinStart"] = Config::getPowerCapWinStart();
    doc["powerCapWinEnd"]   = Config::getPowerCapWinEnd();
    doc["ecoWinEnabled"] = Config::isEcoWinEnabled() ? 1 : 0;
    doc["ecoWinStart"]   = Config::getEcoWinStart();
    doc["ecoWinEnd"]     = Config::getEcoWinEnd();
    doc["ecoWinFreq"]    = Config::getEcoWinFreq();
    doc["ecoWinVolt"]    = Config::getEcoWinVolt();
    doc["ecoWinActive"]  = Config::isEcoWinActive() ? 1 : 0;
    doc["screenOffSec"]  = Config::getScreenOffSec();
    doc["ethKeepWifi"]   = Config::isEthKeepWifi();
    doc["quietEnabled"]  = Config::isQuietEnabled() ? 1 : 0;
    doc["quietStart"]    = Config::getQuietStart();
    doc["quietEnd"]      = Config::getQuietEnd();
    doc["quietMax"]      = Config::getQuietMax();
    {
        char *tz = Config::getTimezone();   // non-const: ArduinoJson copies it
        doc["timezone"] = tz;
        free(tz);
        doc["staticIp"] = Config::isStaticIp() ? 1 : 0;
        char *sa = Config::getStaticIpAddr(); doc["staticAddr"] = sa ? sa : ""; free(sa);
        char *sm = Config::getStaticIpMask(); doc["staticMask"] = sm ? sm : ""; free(sm);
        char *sg = Config::getStaticIpGw(); doc["staticGw"] = sg ? sg : ""; free(sg);
        char *sd = Config::getStaticIpDns(); doc["staticDns"] = sd ? sd : ""; free(sd);
        char *ntp = Config::getNtpServer();
        doc["ntpServer"] = ntp ? ntp : "";
        free(ntp);
    }

    // --- mempool ---
    {
        doc["mempoolCustom"] = Config::isMempoolCustom();
        char *mempoolUrl = Config::getMempoolUrl();
        doc["mempoolUrl"] = mempoolUrl;
        free(mempoolUrl);
    }

    // --- display ---
    doc["flipScreen"]    = board->isFlipScreenEnabled() ? 1 : 0;
    doc["displayProfile"] = Config::getDisplayProfile();
    doc["invertScreen"]  = Config::isInvertScreenEnabled() ? 1 : 0;
    doc["autoScreenOff"] = Config::isAutoScreenOffEnabled() ? 1 : 0;

    return sendJsonResponse(req, doc);
}

// ---------------------------------------------------------------------------
// PATCH /api/v2/settings
// ---------------------------------------------------------------------------
// Accepts the same structure as GET /api/v2/settings (all fields optional).
// Pool settings use a pools[] array instead of flat fallback* prefixes.

esp_err_t PATCH_V2_settings(httpd_req_t *req)
{
    ConGuard g(http_server, req);

    if (is_network_allowed(req) != ESP_OK) {
        return httpd_resp_send_err(req, HTTPD_401_UNAUTHORIZED, "Unauthorized");
    }

    if (set_cors_headers(req) != ESP_OK) {
        httpd_resp_send_500(req);
        return ESP_FAIL;
    }

    if (validateOTP(req) != ESP_OK) {
        return ESP_FAIL;
    }

    PSRAMAllocator allocator;
    JsonDocument doc(&allocator);

    esp_err_t err = getJsonData(req, doc);
    if (err != ESP_OK) {
        return err;
    }

    // --- network ---
    if (doc["ssid"].is<const char*>()) {
        Config::setWifiSSID(doc["ssid"].as<const char*>());
    }
    if (doc["ssid2"].is<const char*>()) {
        const char *v = doc["ssid2"].as<const char*>();
        if (strlen(v) <= 32) { Config::setWifiSSID2(v); }
    }
    if (doc["wifiPass2"].is<const char*>()) {
        const char *v = doc["wifiPass2"].as<const char*>();
        if (strlen(v) <= 63) { Config::setWifiPass2(v); }
    }
    if (doc["poolWatchdog"].is<bool>()) {
        Config::setPoolWatchdog(doc["poolWatchdog"].as<bool>());
    }
    if (doc["poolWatchdogMin"].is<uint16_t>()) {
        uint16_t v = doc["poolWatchdogMin"].as<uint16_t>();
        if (v >= 5 && v <= 120) { Config::setPoolWatchdogMin(v); }
    }
    if (doc["thermalStep"].is<bool>()) {
        Config::setThermalStep(doc["thermalStep"].as<bool>());
    }
    if (doc["revertGuard"].is<bool>()) {
        Config::setRevertGuard(doc["revertGuard"].as<bool>());
    }
    if (doc["revertGuardLimit"].is<float>() || doc["revertGuardLimit"].is<int>()) {
        float lim = doc["revertGuardLimit"].as<float>();
        if (lim >= 1.0f && lim <= 20.0f) { Config::setRevertGuardLimit10((uint16_t) (lim * 10.0f + 0.5f)); }
    }
    if (doc["wifiPass"].is<const char*>()) {
        Config::setWifiPass(doc["wifiPass"].as<const char*>());
    }
    if (doc["hostname"].is<const char*>()) {
        Config::setHostname(doc["hostname"].as<const char*>());
    }

    // --- ASIC settings ---
    // remember what was running so the events log can say "600 MHz / 1130 mV -> 575 MHz / 1100 mV"
    const uint16_t prevFreq = Config::getAsicFrequency(0), prevVolt = Config::getAsicVoltage(0);
    if (doc["coreVoltage"].is<uint16_t>()) {
        uint16_t v = doc["coreVoltage"].as<uint16_t>();
        if (v > 0) Config::setAsicVoltage(v);
    }
    if (doc["frequency"].is<uint16_t>()) {
        uint16_t f = doc["frequency"].as<uint16_t>();
        if (f > 0) Config::setAsicFrequency(f);
    }
    {
        // a sweep makes many changes: within 15 minutes keep the first "from" and show the latest "to"
        static uint16_t s_fromF = 0, s_fromV = 0;
        static int64_t s_lastUs = 0;
        uint16_t nf = Config::getAsicFrequency(0), nv = Config::getAsicVoltage(0);
        if ((nf != prevFreq || nv != prevVolt) && prevFreq > 0 && prevVolt > 0) {
            int64_t nowUs = esp_timer_get_time();
            // Discord note for a change made on purpose; "notify": false is sent by the Lab for its test steps
            static int64_t s_lastDiscordUs = 0;
            const bool quiet = doc["notify"].is<bool>() && !doc["notify"].as<bool>();
            if (!quiet && (s_lastDiscordUs == 0 || nowUs - s_lastDiscordUs > 15000000LL)) {
                s_lastDiscordUs = nowUs;
                char dm[160];
                snprintf(dm, sizeof(dm), ":gear: Setting changed: %u MHz / %u mV to %u MHz / %u mV (made from the web page).",
                         (unsigned) prevFreq, (unsigned) prevVolt, (unsigned) nf, (unsigned) nv);
                discordAlerter.sendInfoMessage(dm);
            }
            {
                double jg, jw, jc;
                journal_read_now(&jg, &jw, &jc);
                journal_note(prevFreq, prevVolt, nf, nv, JR_SRC_WEB, jg, jw, jc);
                // the opt-in guard watches changes made from the web page, but not the Lab's test steps
                if (!quiet && Config::isRevertGuard() && !(jc >= 0.0 && jc > Config::getRevertGuardLimit10() / 10.0)) {
                    journal_guard_arm(prevFreq, prevVolt, nf, nv, jc);
                }
            }
            if (s_fromF == 0 || nowUs - s_lastUs > 15LL * 60 * 1000000) { s_fromF = prevFreq; s_fromV = prevVolt; }
            s_lastUs = nowUs;
            if (nf == s_fromF && nv == s_fromV) { s_fromF = 0; }   // back where it started: nothing to report
            else {
                char t[64];
                snprintf(t, sizeof(t), "Settings: %u MHz / %u mV -> %u MHz / %u mV", s_fromF, s_fromV, nf, nv);
                events_add("setting", t);
            }
        }
    }
    if (doc["jobInterval"].is<uint16_t>()) {
        uint16_t ji = doc["jobInterval"].as<uint16_t>();
        if (ji > 0) Config::setAsicJobInterval(ji);
    }
    if (doc["stratumDifficulty"].is<uint32_t>()) {
        Config::setStratumDifficulty(doc["stratumDifficulty"].as<uint32_t>());
    }
    if (doc["vrFrequency"].is<uint32_t>() && doc["vrFrequency"].as<uint32_t>() > 0) {
        Config::setVrFrequency(doc["vrFrequency"].as<uint32_t>());
    }

    // --- mining schedule ---
    if (doc["schedEnabled"].is<bool>()) {
        Config::setScheduleEnabled(doc["schedEnabled"].as<bool>());
    }
    if (doc["schedStart"].is<uint16_t>() && doc["schedStart"].as<uint16_t>() < 1440) {
        Config::setScheduleStart(doc["schedStart"].as<uint16_t>());
    }
    if (doc["schedEnd"].is<uint16_t>() && doc["schedEnd"].as<uint16_t>() < 1440) {
        Config::setScheduleEnd(doc["schedEnd"].as<uint16_t>());
    }
    // --- eco window ---
    if (doc["powerCapW"].is<uint16_t>()) {
        uint16_t pc = doc["powerCapW"].as<uint16_t>();
        if (pc == 0 || (pc >= 15 && pc <= 300)) Config::setPowerCap(pc);
    }
    if (doc["powerCapWinW"].is<uint16_t>()) {
        uint16_t pc = doc["powerCapWinW"].as<uint16_t>();
        if (pc == 0 || (pc >= 15 && pc <= 300)) Config::setPowerCapWinW(pc);
    }
    if (doc["powerCapWinStart"].is<uint16_t>() && doc["powerCapWinStart"].as<uint16_t>() < 1440) {
        Config::setPowerCapWinStart(doc["powerCapWinStart"].as<uint16_t>());
    }
    if (doc["powerCapWinEnd"].is<uint16_t>() && doc["powerCapWinEnd"].as<uint16_t>() < 1440) {
        Config::setPowerCapWinEnd(doc["powerCapWinEnd"].as<uint16_t>());
    }
    if (doc["autoTune"].is<bool>()) {
        Config::setAutoTune(doc["autoTune"].as<bool>());
    }
    if (doc["ecoWinEnabled"].is<bool>()) {
        Config::setEcoWinEnabled(doc["ecoWinEnabled"].as<bool>());
    }
    if (doc["ecoWinStart"].is<uint16_t>() && doc["ecoWinStart"].as<uint16_t>() < 1440) {
        Config::setEcoWinStart(doc["ecoWinStart"].as<uint16_t>());
    }
    if (doc["ecoWinEnd"].is<uint16_t>() && doc["ecoWinEnd"].as<uint16_t>() < 1440) {
        Config::setEcoWinEnd(doc["ecoWinEnd"].as<uint16_t>());
    }
    if (doc["ecoWinFreq"].is<uint16_t>()) {
        uint16_t f = doc["ecoWinFreq"].as<uint16_t>();
        if (f == 0 || (f >= 200 && f <= 1200)) Config::setEcoWinFreq(f);
    }
    if (doc["ecoWinVolt"].is<uint16_t>()) {
        uint16_t v = doc["ecoWinVolt"].as<uint16_t>();
        Board* bd = SYSTEM_MODULE.getBoard();
        if (v == 0 || (v >= bd->getAbsMinAsicVoltageMillis() && v <= bd->getAbsMaxAsicVoltageMillis())) Config::setEcoWinVolt(v);
    }
    if (doc["quietEnabled"].is<bool>()) {
        Config::setQuietEnabled(doc["quietEnabled"].as<bool>());
    }
    if (doc["quietStart"].is<uint16_t>() && doc["quietStart"].as<uint16_t>() < 1440) {
        Config::setQuietStart(doc["quietStart"].as<uint16_t>());
    }
    if (doc["quietEnd"].is<uint16_t>() && doc["quietEnd"].as<uint16_t>() < 1440) {
        Config::setQuietEnd(doc["quietEnd"].as<uint16_t>());
    }
    if (doc["quietMax"].is<uint16_t>()) {
        uint16_t m = doc["quietMax"].as<uint16_t>();
        if (m >= 20 && m <= 100) { Config::setQuietMax(m); }
    }
    if (doc["screenOffSec"].is<uint16_t>()) {
        uint16_t t = doc["screenOffSec"].as<uint16_t>();
        if (t >= 10 && t <= 3600) Config::setScreenOffSec(t);
    }
    if (doc["ethKeepWifi"].is<bool>()) {
        Config::setEthKeepWifi(doc["ethKeepWifi"].as<bool>());
    }
    if (doc["timezone"].is<const char*>()) {
        const char *tz = doc["timezone"].as<const char*>();
        if (tz && tz[0] && strlen(tz) < 64) {
            Config::setTimezone(tz);
            sntp.applyTimezone();
        }
    }

    if (doc["ntpServer"].is<const char*>()) {
        const char *ns = doc["ntpServer"].as<const char*>();
        bool ok = ns && strlen(ns) < 64;
        for (const char *c = ns; ok && *c; c++) {
            ok = (*c >= '0' && *c <= '9') || (*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || *c == '.' || *c == '-';
        }
        if (!ok) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "time server must be a host name or address");
        }
        Config::setNtpServer(ns);   // takes effect after the next restart
    }

    if (doc["staticIp"].is<bool>() || doc["staticAddr"].is<const char*>() || doc["staticMask"].is<const char*>() ||
        doc["staticGw"].is<const char*>() || doc["staticDns"].is<const char*>()) {
        char *ca = Config::getStaticIpAddr(), *cm = Config::getStaticIpMask(), *cg = Config::getStaticIpGw(), *cd = Config::getStaticIpDns();
        struct Frees { char *a, *b, *c, *d; ~Frees() { free(a); free(b); free(c); free(d); } } guard{ca, cm, cg, cd};
        const char *na = doc["staticAddr"].is<const char*>() ? doc["staticAddr"].as<const char*>() : ca;
        const char *nm = doc["staticMask"].is<const char*>() ? doc["staticMask"].as<const char*>() : cm;
        const char *ng = doc["staticGw"].is<const char*>() ? doc["staticGw"].as<const char*>() : cg;
        const char *nd = doc["staticDns"].is<const char*>() ? doc["staticDns"].as<const char*>() : cd;
        bool want = doc["staticIp"].is<bool>() ? doc["staticIp"].as<bool>() : Config::isStaticIp();
        if (want && !wifi_static_ip_valid(na, nm, ng, nd)) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST,
                                       "fixed address not valid: address and gateway must be on the same network and the mask must be like 255.255.255.0");
        }
        if (na && strlen(na) < 16) { Config::setStaticIpAddr(na); }
        if (nm && strlen(nm) < 16) { Config::setStaticIpMask(nm); }
        if (ng && strlen(ng) < 16) { Config::setStaticIpGw(ng); }
        if (nd && strlen(nd) < 16) { Config::setStaticIpDns(nd); }
        Config::setStaticIp(want);   // takes effect after the next restart
    }

    // --- display ---
    if (doc["flipScreen"].is<bool>()) {
        Config::setFlipScreen(doc["flipScreen"].as<bool>());
    }
    if (doc["displayProfile"].is<uint16_t>()) {
        Config::setDisplayProfile(doc["displayProfile"].as<uint16_t>());
    }
    if (doc["invertScreen"].is<bool>()) {
        Config::setInvertScreen(doc["invertScreen"].as<bool>());
    }
    if (doc["autoScreenOff"].is<bool>()) {
        Config::setAutoScreenOff(doc["autoScreenOff"].as<bool>());
    }
    if (doc["mempoolCustom"].is<bool>()) {
        Config::setMempoolCustom(doc["mempoolCustom"].as<bool>());
    }
    if (doc["mempoolUrl"].is<const char*>()) {
        Config::setMempoolUrl(doc["mempoolUrl"].as<const char*>());
    }
    if (doc["invertFanPolarity"].is<bool>()) {
        Config::setFanPolarity(doc["invertFanPolarity"].as<bool>());
    }
#if defined(NERDAXE) || defined(NERDAXEGAMMA)
    if (doc["pidUseMax"].is<bool>()) {
        Config::setFanPidUseMax(doc["pidUseMax"].as<bool>());
    }
#endif

    // --- misc ---
    if (doc["stratumKeep"].is<bool>() || doc["stratumKeep"].is<int>()) {
        bool value = doc["stratumKeep"].as<int>() != 0;
        Config::setStratumKeepaliveEnabled(value);
    }
    if (doc["canMaster"].is<bool>() || doc["canMaster"].is<int>()) {
        bool value = doc["canMaster"].as<int>() != 0;
        Config::setCanEnabled(value);
    }

    // --- fans[] ---
    if (doc["fans"].is<JsonArray>()) {
        JsonArray fans = doc["fans"].as<JsonArray>();
        int ch = 0;
        for (JsonObject fan : fans) {
            if (ch > 1) break;
            if (fan["mode"].is<uint16_t>())
                Config::setFanMode(ch, fan["mode"].as<uint16_t>());
            if (fan["manualSpeed"].is<uint16_t>())
                Config::setFanManualSpeed(ch, fan["manualSpeed"].as<uint16_t>());
            if (fan["overheatTemp"].is<uint16_t>())
                Config::setFanOverheatTemp(ch, fan["overheatTemp"].as<uint16_t>());
            if (fan["pid"].is<JsonObject>()) {
                JsonObject p = fan["pid"].as<JsonObject>();
                if (p["targetTemp"].is<uint16_t>())
                    Config::setFanPidTargetTemp(ch, p["targetTemp"].as<uint16_t>());
                if (p["p"].is<float>())
                    Config::setFanPidP(ch, (uint16_t)(p["p"].as<float>() * 100.0f));
                if (p["i"].is<float>())
                    Config::setFanPidI(ch, (uint16_t)(p["i"].as<float>() * 100.0f));
                if (p["d"].is<float>())
                    Config::setFanPidD(ch, (uint16_t)(p["d"].as<float>() * 100.0f));
            }
            ch++;
        }
    }

    // --- pools[] ---
    if (doc["poolMode"].is<uint16_t>()) {
        Config::setPoolMode(doc["poolMode"].as<uint16_t>());
    }
    if (doc["poolBalance"].is<uint16_t>()) {
        Config::setPoolBalance(doc["poolBalance"].as<uint16_t>());
    }

    bool verifyChanged[2] = {false, false};

    if (doc["pools"].is<JsonArray>()) {
        JsonArray pools = doc["pools"].as<JsonArray>();

        for (int i = 0; i < (int)pools.size() && i < 2; i++) {
            JsonObject pool = pools[i].as<JsonObject>();

            if (pool["url"].is<const char*>()) {
                if (i == 0) Config::setStratumURL(pool["url"].as<const char*>());
                else        Config::setStratumFallbackURL(pool["url"].as<const char*>());
            }
            if (pool["port"].is<uint16_t>()) {
                if (i == 0) Config::setStratumPortNumber(pool["port"].as<uint16_t>());
                else        Config::setStratumFallbackPortNumber(pool["port"].as<uint16_t>());
            }
            if (pool["user"].is<const char*>()) {
                if (i == 0) Config::setStratumUser(pool["user"].as<const char*>());
                else        Config::setStratumFallbackUser(pool["user"].as<const char*>());
            }
            if (pool["password"].is<const char*>()) {
                if (i == 0) Config::setStratumPass(pool["password"].as<const char*>());
                else        Config::setStratumFallbackPass(pool["password"].as<const char*>());
            }
            if (pool["enonceSubscribe"].is<bool>()) {
                if (i == 0) Config::setStratumEnonceSubscribe(pool["enonceSubscribe"].as<bool>());
                else        Config::setStratumFallbackEnonceSubscribe(pool["enonceSubscribe"].as<bool>());
            }
            if (pool["tls"].is<bool>()) {
                if (i == 0) Config::setStratumTLS(pool["tls"].as<bool>());
                else        Config::setStratumFallbackTLS(pool["tls"].as<bool>());
            }
            if (pool["protocol"].is<uint16_t>()) {
                if (i == 0) Config::setStratumProtocol(pool["protocol"].as<uint16_t>());
                else        Config::setFallbackStratumProtocol(pool["protocol"].as<uint16_t>());
            }
            if (pool["sv2AuthorityPubkey"].is<const char*>()) {
                if (i == 0) Config::setSV2AuthorityPubkey(pool["sv2AuthorityPubkey"].as<const char*>());
                else        Config::setFallbackSV2AuthorityPubkey(pool["sv2AuthorityPubkey"].as<const char*>());
            }
            if (pool["sv2ChannelType"].is<uint16_t>()) {
                if (i == 0) Config::setSV2ChannelType(pool["sv2ChannelType"].as<uint16_t>());
                else        Config::setFallbackSV2ChannelType(pool["sv2ChannelType"].as<uint16_t>());
            }
            if (pool["sv2RequireAuth"].is<bool>()) {
                if (i == 0) Config::setSV2RequireAuth(pool["sv2RequireAuth"].as<bool>());
                else        Config::setFallbackSV2RequireAuth(pool["sv2RequireAuth"].as<bool>());
            }

            // Coinbase verification
            if (pool["coinbaseVerifyMode"].is<uint16_t>()) {
                verifyChanged[i] |= Config::getCoinbaseVerifyMode(i) != pool["coinbaseVerifyMode"].as<uint16_t>();
                Config::setCoinbaseVerifyMode(i, pool["coinbaseVerifyMode"].as<uint16_t>());
            }
            if (pool["coinbaseMaxFee"].is<float>()) {
                uint16_t newVal = (uint16_t)roundf(pool["coinbaseMaxFee"].as<float>() * 10.0f);
                verifyChanged[i] |= Config::getCoinbaseMaxFee(i) != newVal;
                Config::setCoinbaseMaxFee(i, newVal);
            }
            if (pool["coinbaseVerifyForce"].is<bool>()) {
                verifyChanged[i] |= Config::getCoinbaseVerifyForce(i) != pool["coinbaseVerifyForce"].as<bool>();
                Config::setCoinbaseVerifyForce(i, pool["coinbaseVerifyForce"].as<bool>());
            }
        }
    }

    // Re-run verification for changed pools
    for (int i = 0; i < 2; i++) {
        if (verifyChanged[i]) {
            STRATUM_MANAGER->clearVerifyBlocked(i);
            STRATUM_MANAGER->resetVerificationStats(i);
        }
        STRATUM_MANAGER->rerunVerification(i);
    }
    if (SYSTEM_MODULE.getBoardError() == Board::Error::COINBASE_VERIFY_FAULT &&
        !STRATUM_MANAGER->isVerifyBlocked(0) && !STRATUM_MANAGER->isVerifyBlocked(1)) {
        SYSTEM_MODULE.clearBoardError();
    }

    doc.clear();

    Config::flush();

    httpd_resp_send_chunk(req, NULL, 0);

    // Reload all subsystems
    Board *board = SYSTEM_MODULE.getBoard();
    board->loadSettings();
    POWER_MANAGEMENT_MODULE.getFanController().loadSettings();
    SYSTEM_MODULE.loadSettings();
    STRATUM_MANAGER->loadSettings();

    return ESP_OK;
}
