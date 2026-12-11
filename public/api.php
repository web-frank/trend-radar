<?php
// Trend Radar API. The app calls it with the login cookie; automation (an LLM agent, scripts) uses a token
// (Authorization: Bearer <contents of AUTH_DIR/api_token>).
//
//   GET    /api/health                 — 200; switches the app into server mode
//   GET    /api/feed                   — cards + swipes + statuses + learned feed state
//   POST   /api/swipe                  — swipe / note / reason (same card_id+swiped_at again = update)
//   POST   /api/swipe/undo             — {card_id, swiped_at}
//   PATCH  /api/cards/{id}             — {status} base status; {goal: true} pins the card
//   POST   /api/goals                  — save a user goal {id, ...}
//   POST   /api/state                  — topic weights, muted topics, "already known", prefs
//   POST   /api/cards        (token)   — upload cards (+ reflection[] weeks, goals[])
//   GET    /api/export?since (token)   — swipes + state export for an agent
//   GET    /api/items        (token)   — raw items archived by the collector
//   POST   /api/items/mark   (token)   — mark items as used in a card / discarded
//   GET    /api/github/rising (token)  — repos gaining stars fastest (from daily snapshots)
//
// Nothing is ever hard-deleted: undone swipes get `undone_at`, replaced/hidden cards get `hidden_at`.
declare(strict_types=1);
require __DIR__ . '/../php/common.php';

const CARD_TYPES = ['temka', 'news', 'trend', 'repo', 'insight', 'fear', 'quote', 'great', 'sales', 'self'];
// Canonical statuses. Legacy Russian values sent by older clients are mapped on write.
const STATUSES = ['studying', 'in_progress', 'done', 'rejected'];
const LEGACY_STATUSES = [
    'изучаю' => 'studying', 'в работе' => 'in_progress', 'сделал' => 'done', 'отказался' => 'rejected',
    'новая' => 'studying', 'выполнена' => 'done', 'отменена' => 'rejected',
    'dropped' => 'rejected',   // the bundled UI calls the canonical "rejected" status "dropped"
];


function db(): PDO {
    static $pdo = null;
    if ($pdo) return $pdo;
    if (!is_dir(dirname(DB_PATH))) @mkdir(dirname(DB_PATH), 0775, true);
    $pdo = new PDO('sqlite:' . DB_PATH, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
    $pdo->exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;');
    $pdo->exec('CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL, demo INTEGER DEFAULT 0,
        created_at TEXT, uploaded_at TEXT NOT NULL, hidden_at TEXT)');
    $pdo->exec('CREATE TABLE IF NOT EXISTS swipes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, type TEXT, title TEXT, decision TEXT NOT NULL,
        note TEXT DEFAULT "", tags TEXT DEFAULT "[]", reason TEXT DEFAULT "", wildcard INTEGER DEFAULT 0,
        swiped_at TEXT NOT NULL, received_at TEXT NOT NULL, undone_at TEXT, UNIQUE(card_id, swiped_at))');
    $pdo->exec('CREATE TABLE IF NOT EXISTS statuses (card_id TEXT PRIMARY KEY, status TEXT, goal INTEGER DEFAULT 0, updated_at TEXT)');
    $pdo->exec('CREATE TABLE IF NOT EXISTS goals (id TEXT PRIMARY KEY, data TEXT NOT NULL, source TEXT, updated_at TEXT)');
    $pdo->exec('CREATE TABLE IF NOT EXISTS reflection (week TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT)');
    $pdo->exec('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)');
    $pdo->exec('CREATE TABLE IF NOT EXISTS state_history (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, value TEXT, saved_at TEXT)');
    // Collector tables (same definitions as collector/collect.py) so /api/items works before the first collector run.
    $pdo->exec("CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY, source_id TEXT, section TEXT, region TEXT, lang TEXT, rubric TEXT, person TEXT,
        title TEXT, url TEXT, norm_url TEXT, title_key TEXT, summary TEXT, image TEXT, author TEXT, metric TEXT,
        published_at TEXT, first_seen TEXT, last_seen TEXT, seen_count INTEGER DEFAULT 1, sources TEXT,
        status TEXT DEFAULT 'new', card_id TEXT, raw TEXT)");
    $pdo->exec('CREATE TABLE IF NOT EXISTS collector_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT, started TEXT, finished TEXT, status TEXT,
        found INTEGER, new_items INTEGER, error TEXT)');
    $pdo->exec('CREATE TABLE IF NOT EXISTS gh_snapshots (
        repo TEXT, day TEXT, stars INTEGER, forks INTEGER, created_at TEXT, description TEXT, homepage TEXT,
        language TEXT, topics TEXT, PRIMARY KEY (repo, day))');
    // Upgrade path for databases created by older versions.
    $cols = fn($t) => array_column($pdo->query("PRAGMA table_info($t)")->fetchAll(), 'name');
    if (!in_array('undone_at', $cols('swipes'), true)) $pdo->exec('ALTER TABLE swipes ADD COLUMN undone_at TEXT');
    if (!in_array('hidden_at', $cols('cards'), true)) $pdo->exec('ALTER TABLE cards ADD COLUMN hidden_at TEXT');
    return $pdo;
}

function api_token_ok(): bool {
    $h = (string) ($_SERVER['HTTP_AUTHORIZATION'] ?? '');
    $t = trim((string) @file_get_contents(AUTH_DIR . '/api_token'));
    return $t !== '' && preg_match('/^Bearer\s+(\S+)$/', $h, $m) && hash_equals($t, $m[1]);
}

function body(): array {
    $raw = (string) file_get_contents('php://input');
    if (strlen($raw) > 5_000_000) json_out(['error' => 'too large'], 413);
    $d = json_decode($raw, true);
    return is_array($d) ? $d : [];
}

function now(): string { return gmdate('c'); }

/** Maps a client-supplied status to a canonical one, or null when it is not valid. */
function normalize_status(string $s): ?string {
    $s = mb_strtolower(trim($s));
    if (in_array($s, STATUSES, true)) return $s;
    return LEGACY_STATUSES[$s] ?? null;
}

$route = trim((string) ($_GET['route'] ?? ''), '/');
$method = $_SERVER['REQUEST_METHOD'];
$byToken = api_token_ok();
$byCookie = is_authed();
if (!$byToken && !$byCookie) json_out(['error' => 'unauthorized'], 401);

try {
    // ---------- health ----------
    if ($route === 'health') json_out(['ok' => true, 'time' => now()]);

    // ---------- feed ----------
    if ($route === 'feed' && $method === 'GET') {
        $pdo = db();
        $from = gmdate('Y-m-d', time() - SHOW_DAYS * 86400);
        $types = "'" . implode("','", CARD_TYPES) . "'";
        $q = $pdo->prepare("SELECT data FROM cards WHERE hidden_at IS NULL AND type IN ($types) AND (
                substr(COALESCE(NULLIF(created_at, ''), uploaded_at), 1, 10) >= :from
                OR id IN (SELECT card_id FROM swipes WHERE decision = 'right' AND undone_at IS NULL)
                OR id IN (SELECT card_id FROM statuses WHERE goal = 1))
            ORDER BY created_at DESC, uploaded_at DESC");
        $q->execute([':from' => $from]);
        $cards = array_map(fn($r) => json_decode($r['data'], true), $q->fetchAll());
        $hasReal = (int) $pdo->query('SELECT COUNT(*) FROM cards WHERE demo = 0 AND hidden_at IS NULL')->fetchColumn() > 0;
        $swipes = array_map(function ($r) {
            return ['card_id' => $r['card_id'], 'type' => $r['type'], 'title' => $r['title'], 'decision' => $r['decision'],
                'note' => $r['note'], 'tags' => json_decode($r['tags'], true) ?: [], 'reason' => $r['reason'],
                'wildcard' => (bool) $r['wildcard'], 'swiped_at' => $r['swiped_at']];
        }, $pdo->query('SELECT * FROM swipes WHERE undone_at IS NULL ORDER BY swiped_at')->fetchAll());
        $base = []; $goalSt = [];
        foreach ($pdo->query('SELECT * FROM statuses')->fetchAll() as $r) {
            if (str_starts_with($r['card_id'], 'g-')) $goalSt[$r['card_id']] = $r['status']; elseif ($r['status']) $base[$r['card_id']] = $r['status'];
        }
        $goals = array_map(fn($r) => json_decode($r['data'], true) + ['source' => $r['source']], $pdo->query("SELECT data, source FROM goals WHERE json_extract(data, '$.hidden') IS NOT 1 ORDER BY updated_at")->fetchAll());
        $refl = array_map(fn($r) => json_decode($r['data'], true), $pdo->query("SELECT data FROM reflection WHERE json_extract(data, '$.hidden') IS NOT 1 ORDER BY week DESC LIMIT 8")->fetchAll());
        $undone = array_map(fn($r) => $r['card_id'] . '|' . $r['swiped_at'], $pdo->query('SELECT card_id, swiped_at FROM swipes WHERE undone_at IS NOT NULL')->fetchAll());
        $state = [];
        foreach ($pdo->query('SELECT key, value, updated_at FROM state')->fetchAll() as $r) $state[$r['key']] = json_decode($r['value'], true);
        json_out(['demo' => !$hasReal, 'cards' => $cards, 'reflection' => $refl, 'goals' => $goals,
            'swipes' => $swipes, 'undone' => $undone, 'base_status' => (object) $base, 'goal_status' => (object) $goalSt, 'state' => (object) $state,
            'settings' => ['app_name' => APP_NAME, 'daily_limit' => DAILY_LIMIT, 'show_days' => SHOW_DAYS, 'lang' => APP_LANG],
            'server_time' => now()]);
    }

    // ---------- swipe ----------
    if ($route === 'swipe' && $method === 'POST') {
        $s = body();
        $dec = (string) ($s['decision'] ?? '');
        if (!($s['card_id'] ?? '') || !in_array($dec, ['right', 'left', 'up'], true) || !($s['swiped_at'] ?? '')) json_out(['error' => 'bad swipe'], 400);
        $st = db()->prepare('INSERT INTO swipes (card_id, type, title, decision, note, tags, reason, wildcard, swiped_at, received_at)
            VALUES (:c, :t, :ti, :d, :n, :tg, :r, :w, :s, :now)
            ON CONFLICT(card_id, swiped_at) DO UPDATE SET decision = excluded.decision, note = excluded.note, tags = excluded.tags, reason = excluded.reason, undone_at = NULL');
        $st->execute([':c' => substr((string) $s['card_id'], 0, 200), ':t' => substr((string) ($s['type'] ?? ''), 0, 20), ':ti' => mb_substr((string) ($s['title'] ?? ''), 0, 300),
            ':d' => $dec, ':n' => mb_substr((string) ($s['note'] ?? ''), 0, 1000), ':tg' => json_encode(array_slice((array) ($s['tags'] ?? []), 0, 10), JSON_UNESCAPED_UNICODE),
            ':r' => mb_substr((string) ($s['reason'] ?? ''), 0, 100), ':w' => !empty($s['wildcard']) ? 1 : 0, ':s' => substr((string) $s['swiped_at'], 0, 40), ':now' => now()]);
        // a right swipe puts the card into the base with the default status (never overwrites an existing one)
        if ($dec === 'right' && !preg_match('/^(note|remind|calib):/', (string) $s['card_id'])) {
            db()->prepare('INSERT OR IGNORE INTO statuses (card_id, status, updated_at) VALUES (?, ?, ?)')->execute([$s['card_id'], 'studying', now()]);
        }
        json_out(['ok' => true]);
    }
    if ($route === 'swipe/undo' && $method === 'POST') {
        $s = body();
        db()->prepare('UPDATE swipes SET undone_at = ? WHERE card_id = ? AND swiped_at = ?')->execute([now(), (string) ($s['card_id'] ?? ''), (string) ($s['swiped_at'] ?? '')]);
        json_out(['ok' => true]);
    }

    // ---------- card statuses ----------
    if (preg_match('#^cards/(.+)$#', $route, $m) && in_array($method, ['PATCH', 'POST'], true)) {
        $id = substr(urldecode($m[1]), 0, 200); $d = body();
        $status = null;
        if (isset($d['status'])) {
            $status = normalize_status((string) $d['status']);   // goals (ids "g-...") use the same statuses
            if ($status === null) json_out(['error' => 'bad status', 'allowed' => STATUSES], 400);
        }
        $st = db()->prepare('INSERT INTO statuses (card_id, status, goal, updated_at) VALUES (:id, :st, :g, :now)
            ON CONFLICT(card_id) DO UPDATE SET status = COALESCE(:st, status), goal = MAX(goal, :g), updated_at = :now');
        $st->execute([':id' => $id, ':st' => $status, ':g' => !empty($d['goal']) ? 1 : 0, ':now' => now()]);
        json_out(['ok' => true, 'status' => $status]);
    }

    // ---------- user goals ----------
    if ($route === 'goals' && $method === 'POST') {
        $g = body();
        if (!($g['id'] ?? '')) json_out(['error' => 'no id'], 400);
        $g['id'] = substr((string) $g['id'], 0, 100);
        $v = json_encode($g, JSON_UNESCAPED_UNICODE);
        if (strlen($v) > 20000) json_out(['error' => 'too large'], 413);
        db()->prepare('INSERT INTO goals (id, data, source, updated_at) VALUES (?, ?, "user", ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
            ->execute([$g['id'], $v, now()]);
        json_out(['ok' => true]);
    }

    // ---------- feed learning state ----------
    if ($route === 'state' && $method === 'POST') {
        $d = body();
        $st = db()->prepare('INSERT INTO state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
        $hist = db()->prepare('INSERT INTO state_history (key, value, saved_at) VALUES (?, ?, ?)');
        foreach (['weights', 'leftCount', 'muted', 'known', 'prefs'] as $k) {
            if (!array_key_exists($k, $d)) continue;
            $v = json_encode($d[$k], JSON_UNESCAPED_UNICODE);
            $st->execute([$k, $v, now()]);
            $hist->execute([$k, $v, now()]);
        }
        json_out(['ok' => true]);
    }

    // ---------- agent: upload cards ----------
    if ($route === 'cards' && $method === 'POST') {
        if (!$byToken) json_out(['error' => 'token required'], 403);
        $d = body(); $pdo = db(); $pdo->beginTransaction();
        // demo cards are only hidden, never deleted
        if (!empty($d['replace_demo'])) $pdo->prepare('UPDATE cards SET hidden_at = ? WHERE demo = 1 AND hidden_at IS NULL')->execute([now()]);
        foreach ((array) ($d['replace_demo_types'] ?? []) as $t) {
            $pdo->prepare('UPDATE cards SET hidden_at = ? WHERE demo = 1 AND hidden_at IS NULL AND type = ?')->execute([now(), (string) $t]);
        }
        $n = 0; $skipped = 0;
        $st = $pdo->prepare('INSERT INTO cards (id, type, data, demo, created_at, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET type = excluded.type, data = excluded.data, demo = excluded.demo, created_at = excluded.created_at, uploaded_at = excluded.uploaded_at, hidden_at = NULL');
        foreach ((array) ($d['cards'] ?? []) as $c) {
            if (!is_array($c) || !($c['id'] ?? '') || !in_array($c['type'] ?? '', CARD_TYPES, true)) { $skipped++; continue; }
            $st->execute([substr((string) $c['id'], 0, 200), $c['type'], json_encode($c, JSON_UNESCAPED_UNICODE), !empty($d['demo']) ? 1 : 0, (string) ($c['created_at'] ?? ''), now()]);
            $n++;
        }
        // weekly reflection summaries and agent-proposed goals
        $nr = 0; $ng = 0;
        foreach ((array) ($d['reflection'] ?? []) as $r) {
            if (!is_array($r) || !($r['week'] ?? '')) continue;
            $pdo->prepare('INSERT INTO reflection (week, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(week) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
                ->execute([substr((string) $r['week'], 0, 40), json_encode($r, JSON_UNESCAPED_UNICODE), now()]);
            $nr++;
        }
        foreach ((array) ($d['goals'] ?? []) as $g) {
            if (!is_array($g) || !($g['id'] ?? '')) continue;
            $pdo->prepare('INSERT INTO goals (id, data, source, updated_at) VALUES (?, ?, "agent", ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
                ->execute([substr((string) $g['id'], 0, 100), json_encode($g, JSON_UNESCAPED_UNICODE), now()]);
            $ng++;
        }
        $pdo->commit();
        json_out(['ok' => true, 'cards' => $n, 'reflection' => $nr, 'goals' => $ng, 'skipped' => $skipped, 'allowed_types' => CARD_TYPES]);
    }

    // ---------- agent: items archived by the collector ----------
    if ($route === 'items' && $method === 'GET') {
        if (!$byToken) json_out(['error' => 'token required'], 403);
        $pdo = db();
        $since = (string) ($_GET['since'] ?? gmdate('c', time() - 3 * 86400));
        $sql = 'SELECT id, source_id, section, region, lang, rubric, person, title, url, summary, image, author, metric,
                       published_at, first_seen, seen_count, sources, status, card_id, raw
                FROM items WHERE COALESCE(published_at, first_seen) >= :since';
        $p = [':since' => $since];
        if (!empty($_GET['section'])) { $sql .= ' AND section = :sec'; $p[':sec'] = (string) $_GET['section']; }
        if (!empty($_GET['status'])) { $sql .= ' AND status = :st'; $p[':st'] = (string) $_GET['status']; }
        $sql .= ' ORDER BY COALESCE(published_at, first_seen) DESC LIMIT ' . max(1, min(3000, (int) ($_GET['limit'] ?? 1500)));
        $q = $pdo->prepare($sql); $q->execute($p);
        $rows = array_map(function ($r) { $r['sources'] = json_decode($r['sources'] ?: '[]', true); $r['raw'] = json_decode($r['raw'] ?: '{}', true); return $r; }, $q->fetchAll());
        $runs = $pdo->query("SELECT source_id, MAX(finished) last, SUM(status='error') errors_total FROM collector_runs GROUP BY source_id")->fetchAll();
        json_out(['since' => $since, 'count' => count($rows), 'items' => $rows, 'runs' => $runs]);
    }
    // mark items as used in a card / discarded (the item itself is kept)
    if ($route === 'items/mark' && $method === 'POST') {
        if (!$byToken) json_out(['error' => 'token required'], 403);
        $d = body();
        $st = db()->prepare('UPDATE items SET status = ?, card_id = COALESCE(?, card_id) WHERE id = ?');
        $n = 0;
        foreach ((array) ($d['marks'] ?? []) as $m) { $st->execute([mb_substr((string) ($m['status'] ?? 'used'), 0, 20), $m['card_id'] ?? null, (string) ($m['id'] ?? '')]); $n += $st->rowCount(); }
        json_out(['ok' => true, 'marked' => $n]);
    }
    // GitHub: repos gaining stars fastest (growth over N days, from daily snapshots)
    if ($route === 'github/rising' && $method === 'GET') {
        if (!$byToken) json_out(['error' => 'token required'], 403);
        $days = max(1, min(30, (int) ($_GET['days'] ?? 7)));
        $pdo = db();
        $last = $pdo->query('SELECT MAX(day) FROM gh_snapshots')->fetchColumn();
        if (!$last) json_out(['rising' => [], 'note' => 'no snapshots yet']);
        $q = $pdo->prepare('SELECT a.repo, a.stars, a.stars - COALESCE(b.stars, a.stars) AS gained, b.day AS since_day,
                a.description, a.homepage, a.language, a.topics, a.created_at
            FROM gh_snapshots a
            LEFT JOIN gh_snapshots b ON b.repo = a.repo AND b.day = (SELECT MIN(day) FROM gh_snapshots c WHERE c.repo = a.repo AND c.day >= date(:last, :off))
            WHERE a.day = :last ORDER BY gained DESC, a.stars DESC LIMIT 100');
        $q->execute([':last' => $last, ':off' => "-$days day"]);
        json_out(['day' => $last, 'days' => $days, 'rising' => $q->fetchAll()]);
    }

    // ---------- agent: export ----------
    if ($route === 'export' && $method === 'GET') {
        if (!$byToken) json_out(['error' => 'token required'], 403);
        $since = (string) ($_GET['since'] ?? '1970-01-01');
        $pdo = db();
        $sw = $pdo->prepare('SELECT * FROM swipes WHERE received_at >= ? OR swiped_at >= ? OR undone_at >= ? ORDER BY swiped_at');
        $sw->execute([$since, $since, $since]);
        $state = [];
        foreach ($pdo->query('SELECT key, value FROM state')->fetchAll() as $r) $state[$r['key']] = json_decode($r['value'], true);
        json_out(['exported_at' => now(), 'since' => $since, 'swipes' => $sw->fetchAll(),
            'statuses' => $pdo->query('SELECT * FROM statuses')->fetchAll(),
            'goals' => array_map(fn($r) => json_decode($r['data'], true) + ['_source' => $r['source']], $pdo->query('SELECT data, source FROM goals')->fetchAll()),
            'reflection' => array_map(fn($r) => json_decode($r['data'], true), $pdo->query('SELECT data FROM reflection ORDER BY week DESC')->fetchAll()),
            'state' => (object) $state]);
    }

    json_out(['error' => 'not found'], 404);
} catch (Throwable $e) {
    error_log('trend-radar api: ' . $e->getMessage());
    json_out(['error' => 'server error'], 500);
}
