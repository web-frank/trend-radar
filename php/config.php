<?php
// Trend Radar configuration.
//
// Values are resolved in this order (first match wins):
//   1. real environment variables (Docker, php-fpm `env[...]`, shell)
//   2. the `.env` file in the project root (KEY=value, one per line)
//   3. defaults relative to the project directory
declare(strict_types=1);

/** Reads KEY=value pairs from the project's .env file (cached). */
function env_file_values(): array {
    static $cache = null;
    if ($cache !== null) return $cache;
    $cache = [];
    $path = dirname(__DIR__) . '/.env';
    if (!is_readable($path)) return $cache;
    foreach (file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [] as $line) {
        $line = trim($line);
        if ($line === '' || $line[0] === '#' || !str_contains($line, '=')) continue;
        [$k, $v] = array_map('trim', explode('=', $line, 2));
        if (preg_match('/^(["\'])(.*)\1$/', $v, $m)) $v = $m[2];           // strip matching quotes
        elseif (($p = strpos($v, ' #')) !== false) $v = rtrim(substr($v, 0, $p)); // inline comment
        $cache[$k] = $v;
    }
    return $cache;
}

/** Returns a config value from env, then .env, then $default. Empty strings count as "unset". */
function cfg(string $key, ?string $default = null): ?string {
    $v = getenv($key);
    if ($v !== false && $v !== '') return $v;
    $f = env_file_values();
    if (isset($f[$key]) && $f[$key] !== '') return $f[$key];
    return $default;
}

/** Resolves a path: absolute stays as is, relative is resolved against the project root. */
function cfg_path(string $key, string $default): string {
    $p = rtrim((string) cfg($key, $default), '/');
    if ($p === '' || $p[0] !== '/') $p = dirname(__DIR__) . '/' . preg_replace('#^(\./)+#', '', $p);
    return $p;
}

$__root = dirname(__DIR__);

define('APP_NAME', (string) cfg('APP_NAME', 'Trend Radar'));
define('DATA_DIR', cfg_path('DATA_DIR', $__root . '/data'));
define('AUTH_DIR', cfg_path('AUTH_DIR', $__root . '/auth'));
// RADAR_DB is accepted as an alias because the collector reads that name.
define('DB_PATH', (cfg('DB_PATH') ?? cfg('RADAR_DB')) !== null ? cfg_path(cfg('DB_PATH') !== null ? 'DB_PATH' : 'RADAR_DB', '') : DATA_DIR . '/radar.db');

// Public origin of the app, e.g. https://radar.example.com (no trailing slash).
// WebAuthn (passkeys) checks the browser's origin against it.
define('APP_ORIGIN', rtrim((string) cfg('APP_ORIGIN', 'http://localhost:8080'), '/'));
// WebAuthn relying-party id: the bare host name of APP_ORIGIN (or a parent domain of it).
define('RP_ID', (string) cfg('RP_ID', (string) parse_url(APP_ORIGIN, PHP_URL_HOST)));

// Cards the app deals per day, and how many days of cards the feed returns.
define('DAILY_LIMIT', max(1, (int) (cfg('DAILY_CARD_LIMIT') ?? cfg('DAILY_LIMIT', '20'))));
define('SHOW_DAYS', max(1, (int) cfg('SHOW_DAYS', '90')));

// UI/content language: two-letter code from LANG ("en", "ru", "en_US.UTF-8" -> "en"). Because LANG is also a
// shell locale variable ("C.UTF-8", ...), the .env value wins and anything that is not a language code means "en".
$__lang = strtolower(substr((string) (env_file_values()['LANG'] ?? cfg('LANG', 'en')), 0, 2));
define('APP_LANG', preg_match('/^[a-z]{2}$/', $__lang) ? $__lang : 'en');
unset($__lang);

// "Secure" cookies need HTTPS. Follows APP_ORIGIN unless forced with COOKIE_SECURE=0|1.
define('COOKIE_SECURE', cfg('COOKIE_SECURE') !== null
    ? in_array(strtolower((string) cfg('COOKIE_SECURE')), ['1', 'true', 'yes', 'on'], true)
    : str_starts_with(APP_ORIGIN, 'https://'));

// Optional: when set, the first-run PIN setup form also asks for this code
// (protects a freshly deployed, publicly reachable instance from being claimed by a stranger).
define('SETUP_CODE', (string) cfg('SETUP_CODE', ''));

$__tz = cfg('TZ');
if ($__tz && in_array($__tz, timezone_identifiers_list(), true)) date_default_timezone_set($__tz);
unset($__root, $__tz);
