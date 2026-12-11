# Collector sidecar: busybox crond runs collector/collect.py on a schedule and writes to the shared SQLite volume.
FROM python:3.12-alpine

RUN apk add --no-cache tzdata su-exec \
 && addgroup -g 82 -S www-data && adduser -u 82 -S -D -G www-data www-data \
 && pip install --no-cache-dir Pillow \
 && mkdir -p /var/lib/trend-radar/data && chown -R www-data:www-data /var/lib/trend-radar

COPY deploy/cron/crontab /etc/crontabs/root
COPY deploy/docker/collector-entrypoint.sh /usr/local/bin/collector-entrypoint.sh
RUN chmod +x /usr/local/bin/collector-entrypoint.sh && chmod 600 /etc/crontabs/root

WORKDIR /app
# Collector code (collector/) is bind-mounted by docker-compose.yml.
ENTRYPOINT ["/usr/local/bin/collector-entrypoint.sh"]
