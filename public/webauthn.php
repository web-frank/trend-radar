<?php
// Passkeys (WebAuthn: Face ID / Touch ID / security keys). Registration requires being signed in with the PIN first.
declare(strict_types=1);
require __DIR__ . '/../php/common.php';

if ($_SERVER['REQUEST_METHOD'] !== 'POST') json_out(['error' => 'method'], 405);
start_session();
$a = (string) ($_GET['a'] ?? '');
$in = json_decode((string) file_get_contents('php://input'), true) ?: [];

/** Checks clientDataJSON and authenticatorData; shared by registration and login. */
function check_common(string $clientJson, string $authData, string $type): array {
    $client = json_decode($clientJson, true);
    if (!is_array($client) || ($client['type'] ?? '') !== $type) json_out(['error' => 'Wrong response type'], 400);
    $expected = (string) ($_SESSION['wa_challenge'] ?? '');
    unset($_SESSION['wa_challenge']);
    if ($expected === '' || !hash_equals($expected, (string) ($client['challenge'] ?? ''))) json_out(['error' => 'Expired request, please try again'], 400);
    if (($client['origin'] ?? '') !== APP_ORIGIN) json_out(['error' => 'Origin mismatch (check APP_ORIGIN)'], 400);
    if (strlen($authData) < 37) json_out(['error' => 'Authenticator data too short'], 400);
    if (!hash_equals(hash('sha256', RP_ID, true), substr($authData, 0, 32))) json_out(['error' => 'RP ID mismatch (check RP_ID)'], 400);
    $flags = ord($authData[32]);
    if (!($flags & 0x01) || !($flags & 0x04)) json_out(['error' => 'User verification required'], 400);
    return ['signCount' => unpack('N', substr($authData, 33, 4))[1]];
}

function new_challenge(): string {
    $c = b64u_enc(random_bytes(32));
    $_SESSION['wa_challenge'] = $c;
    return $c;
}

switch ($a) {
    case 'reg-options':
        if (!is_authed()) json_out(['error' => 'Sign in with your PIN first'], 401);
        json_out([
            'challenge' => new_challenge(),
            'rp' => ['id' => RP_ID, 'name' => APP_NAME],
            'user' => ['id' => b64u_enc(hash('sha256', 'trend-radar-owner', true)), 'name' => 'owner', 'displayName' => APP_NAME],
            'exclude' => array_map(fn($p) => $p['id'], passkeys()),
        ]);

    case 'reg-verify':
        if (!is_authed()) json_out(['error' => 'Sign in with your PIN first'], 401);
        $id = (string) ($in['id'] ?? '');
        $spki = b64u_dec((string) ($in['publicKey'] ?? ''));
        $alg = (int) ($in['publicKeyAlgorithm'] ?? 0);
        $authData = b64u_dec((string) ($in['authenticatorData'] ?? ''));
        $client = b64u_dec((string) ($in['clientDataJSON'] ?? ''));
        if ($id === '' || $spki === '' || !in_array($alg, [-7, -257], true)) json_out(['error' => 'Incomplete key data'], 400);
        $c = check_common($client, $authData, 'webauthn.create');
        $pem = "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($spki), 64, "\n") . "-----END PUBLIC KEY-----\n";
        if (!openssl_pkey_get_public($pem)) json_out(['error' => 'Public key is not readable'], 400);
        $list = array_filter(passkeys(), fn($p) => $p['id'] !== $id);
        $list[] = ['id' => $id, 'pem' => $pem, 'alg' => $alg, 'signCount' => $c['signCount'],
            'created' => date('c'), 'device' => substr((string) ($_SERVER['HTTP_USER_AGENT'] ?? ''), 0, 120)];
        save_passkeys($list);
        json_out(['ok' => true]);

    case 'login-options':
        if (wait_seconds() > 0) json_out(['error' => 'Too many attempts, please wait'], 429);
        $list = passkeys();
        if (!$list) json_out(['error' => 'No passkey registered yet'], 404);
        json_out(['challenge' => new_challenge(), 'rpId' => RP_ID, 'allow' => array_map(fn($p) => $p['id'], $list)]);

    case 'login-verify':
        if (wait_seconds() > 0) json_out(['error' => 'Too many attempts, please wait'], 429);
        $id = (string) ($in['id'] ?? '');
        $list = passkeys();
        $idx = null;
        foreach ($list as $i => $p) if (hash_equals($p['id'], $id)) $idx = $i;
        if ($idx === null) { record_fail(); json_out(['error' => 'Key not found'], 401); }
        $authData = b64u_dec((string) ($in['authenticatorData'] ?? ''));
        $client = b64u_dec((string) ($in['clientDataJSON'] ?? ''));
        $sig = b64u_dec((string) ($in['signature'] ?? ''));
        $c = check_common($client, $authData, 'webauthn.get');
        $ok = openssl_verify($authData . hash('sha256', $client, true), $sig, $list[$idx]['pem'], OPENSSL_ALGO_SHA256) === 1;
        if (!$ok) { record_fail(); json_out(['error' => 'Signature verification failed'], 401); }
        $old = (int) $list[$idx]['signCount'];
        if ($c['signCount'] > 0 && $old > 0 && $c['signCount'] <= $old) { record_fail(); json_out(['error' => 'Possible cloned key'], 401); }
        $list[$idx]['signCount'] = $c['signCount'];
        $list[$idx]['lastUsed'] = date('c');
        save_passkeys($list);
        clear_ip();
        grant();
        json_out(['ok' => true]);

    case 'status':
        json_out(['authed' => is_authed(), 'passkeys' => count(passkeys())]);

    case 'remove-all':
        if (!is_authed()) json_out(['error' => 'Sign in with your PIN first'], 401);
        save_passkeys([]);
        json_out(['ok' => true]);
}
json_out(['error' => 'unknown action'], 400);
