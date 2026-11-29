#!/bin/sh
# Fails if code writes flash/NVS outside the few files that are allowed to.
# Tasks created with xTaskCreatePSRAM() have their stack in PSRAM and must never
# touch flash (that caused a boot loop). Config writes go through nvs_config.cpp,
# the event log through events.cpp; both use their own normal-stack task.
cd "$(dirname "$0")/../main" || exit 2
bad=$(grep -rnE "nvs_set_|nvs_commit|nvs_erase|esp_partition_(write|erase)|esp_flash_(write|erase)|esp_ota_(write|begin)" \
  --include=*.cpp --include=*.c --include=*.h . 2>/dev/null \
  | grep -v "^./http_server/axe-os" \
  | grep -vE "^./(nvs_config\.cpp|events\.cpp|daily_log\.cpp|tasks/can_master_task\.cpp|http_server/handler_(ota|recovery)|http_server/.*ota|boards/|network/)" )
if [ -n "$bad" ]; then
  echo "Direct flash/NVS writes outside the allowed files:"; echo "$bad"; exit 1
fi
echo "flash-write check OK"
