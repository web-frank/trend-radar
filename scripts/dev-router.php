<?php
// Router for PHP's built-in server (no Docker):  make dev   (php -S 127.0.0.1:8080 scripts/dev-router.php)
// Mirrors the nginx setup: /api/* -> api.php, PHP pages from public/, everything else from app/ after sign-in.
declare(strict_types=1);
$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$root = dirname(__DIR__);

if (str_starts_with($path, '/api/')) {
    $_GET['route'] = substr($path, 5);
    chdir($root . '/public');
    require $root . '/public/api.php';
    return true;
}
if (in_array($path, ['/login.php', '/logout.php', '/webauthn.php'], true)) {
    chdir($root . '/public');
    require $root . '/public' . $path;
    return true;
}
if ($path === '/robots.txt') { header('Content-Type: text/plain'); readfile($root . '/public/robots.txt'); return true; }

require_once $root . '/php/common.php';
$public = $path === '/manifest.webmanifest' || str_starts_with($path, '/icons/');
if (!$public && !is_authed()) { header('Location: /login.php'); return true; }

$file = realpath($root . '/app' . ($path === '/' ? '/index.html' : $path));
if (!$file || !str_starts_with($file, $root . '/app/') || !is_file($file)) { http_response_code(404); echo 'Not found'; return true; }
$types = ['html' => 'text/html', 'js' => 'text/javascript', 'css' => 'text/css', 'png' => 'image/png', 'webmanifest' => 'application/manifest+json', 'svg' => 'image/svg+xml', 'json' => 'application/json'];
header('Content-Type: ' . ($types[pathinfo($file, PATHINFO_EXTENSION)] ?? 'application/octet-stream'));
readfile($file);
return true;
