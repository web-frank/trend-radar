<?php
// Shared auth helpers: PIN login, long-lived cookie, brute-force protection, sessions for passkeys (WebAuthn).
declare(strict_types=1);

require_once __DIR__ . '/config.php';

const COOKIE = 'trend_radar_auth';
const IP_MAX_FAILS = 5;          // wrong attempts per IP...
const IP_WINDOW = 900;           // ...within 15 minutes
const GLOBAL_MAX_FAILS = 30;     // wrong attempts overall...
const GLOBAL_WINDOW = 3600;      // ...within an hour; after that, login is closed for everyone until it expires

/** Creates the auth directory tree (private to the PHP user). */
function ensure_auth_dir(): void {
    foreach ([AUTH_DIR, AUTH_DIR . '/sessions'] as $d) {
        if (!is_dir($d)) @mkdir($d, 0700, true);
    }
}
ensure_auth_dir();

/** Random hex secret stored in a 0600 file; created on first use. */
function secret_file(string $name): string {
    $p = AUTH_DIR . '/' . $name;
    $v = trim((string) @file_get_contents($p));
    if ($v !== '') return $v;
    $v = bin2hex(random_bytes(32));
    $fh = @fopen($p, 'x');                       // 'x' = create exclusively, so two requests can't overwrite each other
    if ($fh) {
        fwrite($fh, $v . "\n");
        fclose($fh);
        @chmod($p, 0600);
        return $v;
    }
    return trim((string) @file_get_contents($p));
}

/** Creates the cookie token and the API token if they do not exist yet. */
function ensure_tokens(): void {
    secret_file('token');
    secret_file('api_token');
}

/** The secret value stored in the login cookie ('' when no PIN was ever set up). */
function token(): string {
    return trim((string) @file_get_contents(AUTH_DIR . '/token'));
}

function pin_hash(): string {
    return trim((string) @file_get_contents(AUTH_DIR . '/pin.hash'));
}

function pin_is_set(): bool {
    return pin_hash() !== '';
}

/**
 * Stores a PIN hash. With $overwrite = false it only succeeds if no PIN exists yet (atomic),
 * which is what the first-run setup uses.
 */
function set_pin(string $pin, bool $overwrite = false): bool {
    $p = AUTH_DIR . '/pin.hash';
    $hash = password_hash($pin, PASSWORD_DEFAULT);
    if ($overwrite) {
        if (file_put_contents($p, $hash . "\n", LOCK_EX) === false) return false;
    } else {
        $fh = @fopen($p, 'x');
        if (!$fh) return false;
        fwrite($fh, $hash . "\n");
        fclose($fh);
    }
    @chmod($p, 0600);
    ensure_tokens();
    return true;
}

function is_authed(): bool {
    $t = token();
    $c = (string) ($_COOKIE[COOKIE] ?? '');
    return $t !== '' && hash_equals($t, $c);
}

function cookie_opts(int $expires): array {
    return ['expires' => $expires, 'path' => '/', 'secure' => COOKIE_SECURE, 'httponly' => true, 'samesite' => 'Lax'];
}

function grant(): void {
    setcookie(COOKIE, token(), cookie_opts(time() + 365 * 86400));
}

function revoke(): void {
    setcookie(COOKIE, '', cookie_opts(time() - 3600));
}

function client_ip(): string {
    // behind nginx, REMOTE_ADDR is already the real client IP (nginx realip module, see deploy/nginx)
    return (string) ($_SERVER['REMOTE_ADDR'] ?? '0');
}

/** Reads and updates the failed-attempt log under a file lock. */
function with_attempts(callable $fn) {
    $path = AUTH_DIR . '/attempts.json';
    $fh = fopen($path, 'c+');
    flock($fh, LOCK_EX);
    $raw = stream_get_contents($fh);
    $data = json_decode($raw ?: '{}', true) ?: [];
    $now = time();
    $data['global'] = array_values(array_filter($data['global'] ?? [], fn($t) => $t > $now - GLOBAL_WINDOW));
    foreach (($data['ip'] ?? []) as $ip => $list) {
        $data['ip'][$ip] = array_values(array_filter($list, fn($t) => $t > $now - IP_WINDOW));
        if (!$data['ip'][$ip]) unset($data['ip'][$ip]);
    }
    $result = $fn($data, $now);
    ftruncate($fh, 0);
    rewind($fh);
    fwrite($fh, json_encode($data));
    fflush($fh);
    flock($fh, LOCK_UN);
    fclose($fh);
    return $result;
}

/** How many seconds the caller must wait (0 = may try). */
function wait_seconds(): int {
    return with_attempts(function (array &$d, int $now) {
        $g = $d['global'] ?? [];
        if (count($g) >= GLOBAL_MAX_FAILS) return max(1, min($g) + GLOBAL_WINDOW - $now);
        $mine = $d['ip'][client_ip()] ?? [];
        if (count($mine) >= IP_MAX_FAILS) return max(1, min($mine) + IP_WINDOW - $now);
        return 0;
    });
}

function record_fail(): void {
    with_attempts(function (array &$d, int $now) {
        $d['global'][] = $now;
        $d['ip'][client_ip()][] = $now;
    });
}

function clear_ip(): void {
    with_attempts(function (array &$d) { unset($d['ip'][client_ip()]); });
}

function start_session(): void {
    // override any server-wide session.cookie_domain from php.ini
    ini_set('session.cookie_domain', '');
    session_name('trend_radar_sess');
    session_set_cookie_params(['lifetime' => 0, 'path' => '/', 'domain' => '', 'secure' => COOKIE_SECURE, 'httponly' => true, 'samesite' => 'Strict']);
    session_save_path(AUTH_DIR . '/sessions');
    session_start();
}

function json_out(array $data, int $code = 200): void {
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

function b64u_enc(string $bin): string {
    return rtrim(strtr(base64_encode($bin), '+/', '-_'), '=');
}

function b64u_dec(string $s): string {
    $s = strtr($s, '-_', '+/');
    return (string) base64_decode($s . str_repeat('=', (4 - strlen($s) % 4) % 4), true);
}

function passkeys(): array {
    $p = AUTH_DIR . '/passkeys.json';
    return is_file($p) ? (json_decode((string) file_get_contents($p), true) ?: []) : [];
}

function save_passkeys(array $list): void {
    file_put_contents(AUTH_DIR . '/passkeys.json', json_encode(array_values($list), JSON_PRETTY_PRINT), LOCK_EX);
    @chmod(AUTH_DIR . '/passkeys.json', 0600);
}
