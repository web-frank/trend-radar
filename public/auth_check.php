<?php
// Used by nginx `auth_request` to gate the static app: 204 = signed in, 401 = redirect to /login.php.
declare(strict_types=1);
require __DIR__ . '/../php/common.php';
http_response_code(is_authed() ? 204 : 401);
header('Cache-Control: no-store');
