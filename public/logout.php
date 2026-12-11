<?php
declare(strict_types=1);
require __DIR__ . '/../php/common.php';
revoke();
header('Cache-Control: no-store');
header('Location: /login.php');
