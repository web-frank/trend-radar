<?php
// CLI helper for authentication files in AUTH_DIR.
//
//   php scripts/setup_auth.php                  set the PIN (prompts, or PIN=123456 env / --pin=123456)
//   php scripts/setup_auth.php --show-token     print the API token (creating it if missing)
//   php scripts/setup_auth.php --rotate-token   issue new cookie + API tokens (signs out all devices)
//   php scripts/setup_auth.php --clear-lockout  forget failed login attempts
//
// Docker:  docker compose exec php php scripts/setup_auth.php
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require __DIR__ . '/../php/common.php';

$opts = getopt('', ['pin::', 'show-token', 'rotate-token', 'clear-lockout']);

if (isset($opts['show-token'])) {
    ensure_tokens();
    echo secret_file('api_token'), "\n";
    exit(0);
}
if (isset($opts['rotate-token'])) {
    foreach (['token', 'api_token'] as $f) @unlink(AUTH_DIR . '/' . $f);
    ensure_tokens();
    echo "New API token: ", secret_file('api_token'), "\nAll devices were signed out.\n";
    exit(0);
}
if (isset($opts['clear-lockout'])) {
    @unlink(AUTH_DIR . '/attempts.json');
    echo "Lockout cleared.\n";
    exit(0);
}

$pin = (string) ($opts['pin'] ?? getenv('PIN') ?: '');
if ($pin === '') {
    fwrite(STDOUT, 'New 6-digit PIN: ');
    if (stripos(PHP_OS, 'WIN') !== 0) @system('stty -echo');
    $pin = trim((string) fgets(STDIN));
    if (stripos(PHP_OS, 'WIN') !== 0) { @system('stty echo'); echo "\n"; }
}
if (!preg_match('/^\d{6}$/', $pin)) { fwrite(STDERR, "The PIN must be exactly 6 digits.\n"); exit(1); }
set_pin($pin, true);
echo "PIN saved in ", AUTH_DIR, "/pin.hash\nAPI token: ", secret_file('api_token'), "\n";
