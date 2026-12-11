<?php
// Login page. On a fresh install (no PIN yet) the same page becomes the first-run PIN setup.
declare(strict_types=1);
require __DIR__ . '/../php/common.php';

header('Cache-Control: no-store');
if (is_authed()) { header('Location: /'); exit; }

$setup = !pin_is_set();
$error = '';
$wait = wait_seconds();
$tooMany = fn(int $w) => 'Too many attempts. Try again in ' . max(1, (int) ceil($w / 60)) . ' min.';

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    if ($wait > 0) {
        $error = $tooMany($wait);
    } elseif ($setup) {
        // ---- first-run setup: choose a PIN ----
        $pin = preg_replace('/\D/', '', (string) ($_POST['pin'] ?? ''));
        $pin2 = preg_replace('/\D/', '', (string) ($_POST['pin2'] ?? ''));
        if (SETUP_CODE !== '' && !hash_equals(SETUP_CODE, (string) ($_POST['code'] ?? ''))) {
            record_fail();
            $error = 'Wrong setup code';
        } elseif (strlen($pin) !== 6) {
            $error = 'The PIN must be exactly 6 digits';
        } elseif (!hash_equals($pin, $pin2)) {
            $error = 'The PINs do not match';
        } elseif (!set_pin($pin)) {
            $error = 'A PIN has already been set. Reload the page.';
        } else {
            grant();
            header('Location: /');
            exit;
        }
    } else {
        // ---- regular login ----
        $pin = preg_replace('/\D/', '', (string) ($_POST['pin'] ?? ''));
        $hash = pin_hash();
        usleep(random_int(250000, 450000)); // slow down brute force
        if ($pin !== '' && $hash !== '' && password_verify($pin, $hash)) {
            ensure_tokens();
            clear_ip();
            grant();
            header('Location: /');
            exit;
        }
        record_fail();
        $error = 'Wrong PIN';
        $wait = wait_seconds();
        if ($wait > 0) $error = $tooMany($wait);
    }
}
$hasPasskey = !$setup && count(passkeys()) > 0;
$name = htmlspecialchars(APP_NAME);
?><!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#f5f6f8">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="<?= $name ?>">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/icon-180.png">
<link rel="icon" href="/icons/favicon.png" type="image/png">
<title><?= $setup ? 'Set up' : 'Sign in' ?> — <?= $name ?></title>
<style>
  :root { --bg:#f5f6f8; --surface:#fff; --text:#15171c; --muted:#5d6472; --line:#dde1e8; --accent:#3d63f5; --bad:#d64545; }
  * { box-sizing: border-box; }
  html, body { height:100%; overflow:hidden; overscroll-behavior:none; touch-action:manipulation; -webkit-text-size-adjust:100%; }
  body { margin:0; min-height:100dvh; display:grid; place-items:center; background:var(--bg); color:var(--text);
    font:15px/1.4 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif; padding:24px 16px; }
  .box { width:100%; max-width:360px; background:var(--surface); border:1px solid var(--line); border-radius:22px; padding:28px 22px;
    box-shadow:0 10px 30px rgba(20,24,40,.08); text-align:center; }
  img { width:64px; height:64px; border-radius:16px; }
  h1 { font-size:22px; margin:14px 0 4px; }
  p { color:var(--muted); margin:0 0 20px; font-size:14px; }
  input { width:100%; height:56px; border-radius:14px; border:1px solid var(--line); background:#f8f9fb; text-align:center;
    font-size:28px; letter-spacing:.5em; padding-left:.5em; color:var(--text); outline:none; }
  input.plain { font-size:16px; letter-spacing:normal; padding:0 14px; margin-bottom:10px; }
  input:focus { border-color:var(--accent); box-shadow:0 0 0 3px rgba(61,99,245,.15); }
  .btn { width:100%; height:48px; margin-top:12px; border-radius:12px; border:1px solid var(--line); background:var(--surface);
    font:600 15px/1 inherit; display:inline-flex; align-items:center; justify-content:center; gap:8px; color:var(--text); cursor:pointer; }
  .btn.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  .btn:active { transform:scale(.97); }
  .err { color:var(--bad); font-size:14px; margin-top:12px; min-height:20px; }
  .or { margin:16px 0 4px; color:var(--muted); font-size:12px; }
  .shake { animation:shake .4s; }
  @keyframes shake { 20%,60% { transform:translateX(-8px); } 40%,80% { transform:translateX(8px); } }
</style>
</head>
<body>
  <form class="box<?= $error ? ' shake' : '' ?>" method="post" autocomplete="off">
    <img src="/icons/icon-192.png" alt="">
    <h1><?= $name ?></h1>
<?php if ($setup): ?>
    <p>First run: choose a 6-digit PIN. It is remembered on this device for a year.</p>
    <?php if (SETUP_CODE !== ''): ?>
      <input class="plain" name="code" type="password" placeholder="Setup code" autocomplete="off" required <?= $wait > 0 ? 'disabled' : '' ?>>
    <?php endif; ?>
    <input name="pin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autofocus aria-label="New PIN" placeholder="······" <?= $wait > 0 ? 'disabled' : '' ?>>
    <input name="pin2" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" aria-label="Repeat PIN" placeholder="······" style="margin-top:10px" <?= $wait > 0 ? 'disabled' : '' ?>>
    <button class="btn primary" type="submit" <?= $wait > 0 ? 'disabled' : '' ?>>Set PIN</button>
<?php else: ?>
    <p>Enter your PIN. This device stays signed in for a year.</p>
    <input name="pin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autofocus aria-label="PIN" <?= $wait > 0 ? 'disabled' : '' ?>>
    <button class="btn primary" type="submit" <?= $wait > 0 ? 'disabled' : '' ?>>Sign in</button>
    <?php if ($hasPasskey): ?>
      <div class="or">or</div>
      <button class="btn" type="button" id="faceid">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3H5a2 2 0 0 0-2 2v2M17 3h2a2 2 0 0 1 2 2v2M7 21H5a2 2 0 0 1-2-2v-2M17 21h2a2 2 0 0 0 2-2v-2M9 9v1M15 9v1M12 9v4h-1M9 16c1.7 1.3 4.3 1.3 6 0"/></svg>
        Sign in with passkey
      </button>
    <?php endif; ?>
<?php endif; ?>
    <div class="err" id="err"><?= htmlspecialchars($error) ?></div>
  </form>
<script>
  document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
  const pin = document.querySelector('input[name=pin]');
  pin && pin.addEventListener('input', () => { if (!pin.form.pin2 && pin.value.replace(/\D/g, '').length === 6) pin.form.submit(); });
  const b64u = { enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    dec: (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)) };
  const fid = document.getElementById('faceid');
  async function faceLogin() {
    const err = document.getElementById('err');
    try {
      const o = await (await fetch('/webauthn.php?a=login-options', { method: 'POST' })).json();
      if (o.error) throw new Error(o.error);
      const cred = await navigator.credentials.get({ publicKey: {
        challenge: b64u.dec(o.challenge), rpId: o.rpId, timeout: 60000, userVerification: 'required',
        allowCredentials: o.allow.map((id) => ({ type: 'public-key', id: b64u.dec(id), transports: ['internal', 'hybrid'] })) } });
      const r = cred.response;
      const res = await (await fetch('/webauthn.php?a=login-verify', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: cred.id, clientDataJSON: b64u.enc(r.clientDataJSON), authenticatorData: b64u.enc(r.authenticatorData), signature: b64u.enc(r.signature) }) })).json();
      if (res.ok) location.href = '/'; else throw new Error(res.error || 'Sign-in failed');
    } catch (e) { err.textContent = e.name === 'NotAllowedError' ? 'Passkey sign-in cancelled' : e.message; }
  }
  fid && fid.addEventListener('click', faceLogin);
</script>
</body>
</html>
