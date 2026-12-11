# PHP-FPM runtime for Trend Radar (pdo_sqlite, openssl, mbstring and json are built into the official image).
FROM php:8.3-fpm-alpine

RUN rm -f /usr/local/etc/php-fpm.d/*.conf /usr/local/etc/php-fpm.d/zz-docker.conf \
 && mkdir -p /var/lib/trend-radar/data /var/lib/trend-radar/auth \
 && chown -R www-data:www-data /var/lib/trend-radar \
 && chmod 700 /var/lib/trend-radar/auth

COPY deploy/php-fpm/trend-radar.conf /usr/local/etc/php-fpm.d/trend-radar.conf

WORKDIR /var/www/html
# Application code (php/, public/, scripts/) is bind-mounted by docker-compose.yml.
EXPOSE 9000
CMD ["php-fpm", "-F"]
