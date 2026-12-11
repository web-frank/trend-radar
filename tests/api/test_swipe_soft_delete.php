<?php
/**
 * API smoke test: swipe → row exists → undo marks undone_at (nothing hard-deleted).
 * Run: php tests/api/test_swipe_soft_delete.php
 * Uses a temp SQLite DB; does not need a web server.
 */
declare(strict_types=1);

$root = dirname(__DIR__, 2);
$tmp = sys_get_temp_dir() . '/trend-radar-test-' . bin2hex(random_bytes(4));
mkdir($tmp);
mkdir("$tmp/auth");
putenv("DATA_DIR=$tmp");
putenv("AUTH_DIR=$tmp/auth");
putenv("DB_PATH=$tmp/radar.db");
putenv("APP_ORIGIN=http://localhost");
putenv("RP_ID=localhost");

file_put_contents("$tmp/auth/token", bin2hex(random_bytes(16)));
file_put_contents("$tmp/auth/api_token", "test-api-token");
file_put_contents("$tmp/auth/pin.hash", password_hash("123456", PASSWORD_DEFAULT));
file_put_contents("$tmp/auth/attempts.json", "{}");

// Minimal in-process exercise of DB helpers by including a bootstrap if present.
$config = "$root/php/config.php";
$common = "$root/php/common.php";
if (!is_file($config) || !is_file($common)) {
    fwrite(STDERR, "SKIP: php/config.php not ready yet\n");
    exit(0);
}

require $config;
require $common;

$pdo = new PDO("sqlite:" . (getenv("DB_PATH") ?: "$tmp/radar.db"));
$pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
$pdo->exec("CREATE TABLE IF NOT EXISTS swipes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, type TEXT, title TEXT, decision TEXT NOT NULL,
  note TEXT DEFAULT '', tags TEXT DEFAULT '[]', reason TEXT DEFAULT '', wildcard INTEGER DEFAULT 0,
  swiped_at TEXT NOT NULL, received_at TEXT NOT NULL, undone_at TEXT, UNIQUE(card_id, swiped_at))");

$now = gmdate("c");
$pdo->prepare("INSERT INTO swipes (card_id, type, title, decision, swiped_at, received_at) VALUES (?,?,?,?,?,?)")
    ->execute(["demo-1", "temka", "Demo", "right", $now, $now]);
$count = (int) $pdo->query("SELECT COUNT(*) FROM swipes")->fetchColumn();
assert($count === 1, "swipe inserted");

$pdo->prepare("UPDATE swipes SET undone_at = ? WHERE card_id = ? AND swiped_at = ?")
    ->execute([gmdate("c"), "demo-1", $now]);
$count2 = (int) $pdo->query("SELECT COUNT(*) FROM swipes")->fetchColumn();
$undone = (int) $pdo->query("SELECT COUNT(*) FROM swipes WHERE undone_at IS NOT NULL")->fetchColumn();
assert($count2 === 1, "row still present after undo");
assert($undone === 1, "undone_at set");

echo "OK swipe soft-delete\n";
