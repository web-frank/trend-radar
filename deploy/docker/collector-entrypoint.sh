#!/bin/sh
# Runs one collection shortly after start (so a fresh install fills up), then hands over to cron.
set -eu
chown www-data:www-data /var/lib/trend-radar/data 2>/dev/null || true
if [ "${COLLECT_ON_START:-1}" = "1" ]; then
  ( sleep 20; su-exec www-data python3 /app/collector/collect.py >/proc/1/fd/1 2>&1 || true ) &
fi
# crond passes its environment (DATA_DIR, GITHUB_TOKEN, TZ, ...) on to the jobs
exec crond -f -l 8 -c /etc/crontabs
