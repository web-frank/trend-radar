#!/usr/bin/env python3
"""Trend Radar collector: walks the configured sources and stores items in a permanent SQLite database.

Nothing is ever deleted. Every item is kept; meeting it again only updates ``last_seen`` and a counter.
The same story coming from several sources is merged (by URL first, then by title) into the ``sources`` field.

Usage::

    python3 collect.py                      # all sources with where=any (e.g. from cron on a server)
    python3 collect.py --only producthunt,showhn
    python3 collect.py --where local --db /tmp/local.db   # sources that block datacenter IPs (run at home)
    python3 collect.py --merge /tmp/local.db              # merge such a database into the main one
    python3 collect.py --github             # daily GitHub star snapshot (repos < 6 months old, 500+ stars)
    python3 collect.py --backfill SOURCE_ID # fill missing summaries/images of stored items

Environment variables (all optional):

    RADAR_DB          SQLite path (default: <project>/data/radar.db)
    RADAR_SOURCES     sources file (default: collector/sources.json next to this script)
    GITHUB_TOKEN      GitHub token, or a path to a file containing it (also accepted: RADAR_GH_TOKEN)
    CHROME_PATH       Chrome/Chromium binary used for sources with ``"render": true``
    FORCE_IPV4        set to 1 to resolve hosts over IPv4 only (useful on hosts without an IPv6 route)
    RADAR_NO_PROXY    set to 1 to ignore system HTTP(S) proxy settings
    RADAR_USER_AGENT  override the User-Agent header
"""
import argparse
import datetime as dt
import email.utils
import hashlib
import html
import json
import os
import re
import shutil
import socket
import sqlite3
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent

DEFAULT_DB = str(ROOT / "data" / "radar.db")
DEFAULT_SOURCES = HERE / "sources.json"
UA = os.environ.get("RADAR_USER_AGENT") or (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128 Safari/537.36")


def NOW():
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def _truthy(name):
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


# ---------------------------------------------------------------- network
def force_ipv4():
    """Resolve hostnames over IPv4 only (optional: enable with FORCE_IPV4=1)."""
    original = socket.getaddrinfo
    socket.getaddrinfo = lambda host, port, family=0, *a, **k: original(host, port, socket.AF_INET, *a, **k)


if _truthy("FORCE_IPV4"):
    force_ipv4()


def build_opener():
    """urllib opener; RADAR_NO_PROXY=1 disables environment/system proxy settings."""
    if _truthy("RADAR_NO_PROXY"):
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener()


OPENER = build_opener()


def fetch(url, headers=None, timeout=25):
    """GET a URL and return the body as text."""
    h = {"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9,ru;q=0.6"}
    h.update(headers or {})
    with OPENER.open(urllib.request.Request(url, headers=h), timeout=timeout) as r:
        return r.read().decode("utf-8", "ignore")


# ---------------------------------------------------------------- database
SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY, source_id TEXT, section TEXT, region TEXT, lang TEXT, rubric TEXT, person TEXT,
  title TEXT, url TEXT, norm_url TEXT, title_key TEXT, summary TEXT, image TEXT, author TEXT, metric TEXT,
  published_at TEXT, first_seen TEXT, last_seen TEXT, seen_count INTEGER DEFAULT 1, sources TEXT,
  status TEXT DEFAULT 'new', card_id TEXT, raw TEXT);
CREATE INDEX IF NOT EXISTS items_section_pub ON items(section, published_at);
CREATE INDEX IF NOT EXISTS items_title_key ON items(title_key);
CREATE INDEX IF NOT EXISTS items_first_seen ON items(first_seen);
CREATE TABLE IF NOT EXISTS collector_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT, started TEXT, finished TEXT, status TEXT,
  found INTEGER, new_items INTEGER, error TEXT);
CREATE TABLE IF NOT EXISTS gh_snapshots (
  repo TEXT, day TEXT, stars INTEGER, forks INTEGER, created_at TEXT, description TEXT, homepage TEXT,
  language TEXT, topics TEXT, PRIMARY KEY (repo, day));
"""


def db_connect(path):
    """Open (and create if needed) the SQLite database."""
    if str(path) != ":memory:":
        Path(path).expanduser().parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path), timeout=30)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA busy_timeout=30000")
    con.executescript(SCHEMA)
    return con


def norm_url(u):
    """Normalise a URL for de-duplication: drop tracking params, www., trailing slash and fragment."""
    try:
        p = urllib.parse.urlsplit(u.strip())
        q = [(k, v) for k, v in urllib.parse.parse_qsl(p.query)
             if not k.lower().startswith(("utm_", "ref", "fbclid", "gclid", "app_id"))]
        path = p.path.rstrip("/") or "/"
        return urllib.parse.urlunsplit((p.scheme.lower(), p.netloc.lower().replace("www.", ""), path, urllib.parse.urlencode(q), ""))
    except Exception:  # noqa: BLE001
        return u


def title_key(t):
    """First 12 words of a lower-cased, punctuation-free title: used to merge the same story across sources."""
    t = re.sub(r"[\W_]+", " ", (t or "").lower(), flags=re.U).strip()
    return " ".join(t.split()[:12])


def clean(text, limit=2000):
    """Strip HTML/CDATA, unescape entities, collapse whitespace and truncate."""
    text = html.unescape(re.sub(r"<!\[CDATA\[|\]\]>", "", text or ""))
    text = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<br\s*/?>|</p>", "\n", text, flags=re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n", text).strip()
    return text[:limit]


def parse_date(s):
    """Parse RFC 2822 or ISO 8601 into a UTC ISO string; None if unparseable."""
    if not s:
        return None
    s = s.strip()
    try:
        return email.utils.parsedate_to_datetime(s).astimezone(dt.timezone.utc).replace(microsecond=0).isoformat()
    except Exception:  # noqa: BLE001
        pass
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(dt.timezone.utc).replace(microsecond=0).isoformat()
    except Exception:  # noqa: BLE001
        return None


def upsert(con, src, it):
    """Insert or update an item. Returns True if the item is new."""
    if not it.get("url") or not it.get("title"):
        return False
    nu = norm_url(it["url"])
    iid = hashlib.sha1(nu.encode()).hexdigest()[:20]
    tk = title_key(it["title"])
    now = NOW()
    row = con.execute("SELECT id, sources, seen_count FROM items WHERE id = ?", (iid,)).fetchone()
    if not row and tk and len(tk) > 12:
        # the same story from another source within the last 10 days: merge
        since = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=10)).isoformat()
        row = con.execute("SELECT id, sources, seen_count FROM items WHERE title_key = ? AND first_seen >= ? LIMIT 1", (tk, since)).fetchone()
    if row:
        sources = json.loads(row[1] or "[]")
        if src["id"] not in sources:
            sources.append(src["id"])
        con.execute("UPDATE items SET last_seen = ?, seen_count = seen_count + 1, sources = ?, metric = COALESCE(?, metric) WHERE id = ?",
                    (now, json.dumps(sources), it.get("metric"), row[0]))
        return False
    con.execute(
        """INSERT INTO items (id, source_id, section, region, lang, rubric, person, title, url, norm_url, title_key, summary,
           image, author, metric, published_at, first_seen, last_seen, seen_count, sources, raw)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)""",
        (iid, src["id"], src["section"], it.get("region") or src.get("region"), it.get("lang") or src.get("lang"),
         src.get("rubric"), src.get("person"), clean(it["title"], 400), it["url"], nu, tk, clean(it.get("summary"), 2000),
         it.get("image"), clean(it.get("author"), 200) or None, it.get("metric"), it.get("published_at"), now, now,
         json.dumps([src["id"]]), json.dumps(it.get("raw") or {}, ensure_ascii=False)[:4000]))
    return True


# ---------------------------------------------------------------- parsers
def p_rss(src):
    """RSS 2.0 / Atom feeds (with a regex fallback for broken XML)."""
    body = fetch(src["url"])
    items = []
    try:
        root = ET.fromstring(body.encode("utf-8"))
        nodes = root.findall(".//item") or root.findall(".//{http://www.w3.org/2005/Atom}entry")
        for n in nodes:
            def g(*tags):
                for t in tags:
                    e = n.find(t)
                    if e is not None:
                        return (e.text or "").strip() or e.attrib.get("href", "")
                return ""
            link = g("link")
            if not link:  # Atom: prefer rel="alternate" (feeds like Blogger list replies/edit/self links first)
                atom_links = n.findall("{http://www.w3.org/2005/Atom}link")
                for e in atom_links:
                    if e.attrib.get("rel", "alternate") == "alternate" and e.attrib.get("href"):
                        link = e.attrib["href"]
                        break
                if not link and atom_links:
                    link = atom_links[0].attrib.get("href", "")
            if not link:  # podcasts: no page link, fall back to guid or the audio enclosure
                gid = g("guid")
                enc = n.find("enclosure")
                link = gid if gid.startswith("http") else (enc.attrib.get("url", "") if enc is not None else "")
            desc = g("{http://purl.org/rss/1.0/modules/content/}encoded", "description",
                     "{http://www.w3.org/2005/Atom}content", "{http://www.w3.org/2005/Atom}summary")
            img = None
            for e in list(n.iter()):
                tag = e.tag.split("}")[-1]
                if tag in ("enclosure", "content", "thumbnail") and e.attrib.get("url") and re.search(r"\.(jpe?g|png|webp|gif)|image", e.attrib.get("type", "") + e.attrib["url"], re.I):
                    img = e.attrib["url"]
                    break
            if not img:
                m = re.search(r'<img[^>]+src=["\']([^"\']+)', desc or "")
                img = m.group(1) if m else None
            items.append({
                "title": g("title", "{http://www.w3.org/2005/Atom}title"), "url": link,
                "summary": re.sub(r"<a[^>]*>(Discussion|Link)</a>\s*\|?", "", desc or "", flags=re.I), "image": img,
                "author": g("{http://purl.org/dc/elements/1.1/}creator", "author", "{http://www.w3.org/2005/Atom}author/{http://www.w3.org/2005/Atom}name"),
                "published_at": parse_date(g("pubDate", "{http://purl.org/dc/elements/1.1/}date", "{http://www.w3.org/2005/Atom}published", "{http://www.w3.org/2005/Atom}updated")),
            })
    except ET.ParseError:
        # malformed XML: extract with regular expressions
        for blk in re.findall(r"<(?:item|entry)[\s>](.*?)</(?:item|entry)>", body, re.S):
            t = re.search(r"<title[^>]*>(.*?)</title>", blk, re.S)
            l = re.search(r"<link>(.*?)</link>", blk, re.S) or re.search(r'<link[^>]+href="([^"]+)"', blk)
            d = re.search(r"<(?:description|summary|content)[^>]*>(.*?)</(?:description|summary|content)>", blk, re.S)
            pd = re.search(r"<(?:pubDate|published|updated|dc:date)>(.*?)<", blk, re.S)
            if t and l:
                items.append({"title": clean(t.group(1)), "url": clean(l.group(1)), "summary": d.group(1) if d else "",
                              "published_at": parse_date(pd.group(1)) if pd else None})
    return items[: src.get("max_items", 60)]


def p_algolia_showhn(src):
    """Hacker News 'Show HN' via the Algolia search API."""
    d = json.loads(fetch(src["url"]))
    out = []
    for h in d.get("hits", []):
        url = h.get("url") or f"https://news.ycombinator.com/item?id={h['objectID']}"
        out.append({"title": re.sub(r"^Show HN:\s*", "", h.get("title") or ""), "url": url,
                    "summary": h.get("story_text") or "", "author": h.get("author"),
                    "metric": f"HN: {h.get('points', 0)} pts, {h.get('num_comments', 0)} comments",
                    "published_at": parse_date(h.get("created_at")),
                    "raw": {"hn": f"https://news.ycombinator.com/item?id={h['objectID']}"}})
    return out


def p_hf(src):
    """Hugging Face trending models or Spaces (JSON API)."""
    d = json.loads(fetch(src["url"]))
    kind = "spaces" if "/spaces" in src["url"] else "models"
    out = []
    for m in d:
        rid = m.get("id") or m.get("modelId")
        if not rid:
            continue
        out.append({"title": rid, "url": f"https://huggingface.co/{'spaces/' if kind == 'spaces' else ''}{rid}",
                    "summary": ", ".join((m.get("tags") or [])[:8]), "metric": f"HF: {m.get('likes', 0)} \u2665",
                    "published_at": parse_date(m.get("createdAt"))})
    return out


def p_c7(src):
    """Markdown README of the 1c7/chinese-independent-developer repository (project list by date)."""
    md = fetch(src["url"])
    out = []
    for sec in re.split(r"\n### (?=\d{4} 年)", md)[1:40]:
        m = re.match(r"(\d{4}) 年 (\d{1,2}) 月 (\d{1,2}) 号添加", sec)
        if not m:
            continue
        day = f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}T00:00:00+00:00"
        for author_blk in re.finditer(r"^#### (.+?) - \[Github\]\((.*?)\)\n((?:\* .*\n?)+)", sec, re.M):
            for name, link, desc in re.findall(r"^\* :\w+: \[(.+?)\]\((.+?)\)[：:](.*)$", author_blk.group(3), re.M):
                out.append({"title": name, "url": link, "summary": re.sub(r"\s*-\s*\[更多介绍\]\(.*?\)", "", desc).strip(),
                            "author": author_blk.group(1), "published_at": day,
                            "raw": {"author_github": author_blk.group(2)}})
    return out[:120]


def p_telegram(src):
    """Public Telegram channel via the t.me/s/<channel> web preview."""
    page_html = fetch(src["url"])
    out = []
    for m in re.finditer(r'data-post="([^"]+)"(.*?)(?=data-post="|$)', page_html, re.S):
        post, blk = m.group(1), m.group(2)
        text = re.search(r'tgme_widget_message_text[^>]*>(.*?)</div>', blk, re.S)
        when = re.search(r'datetime="([^"]+)"', blk)
        views = re.search(r'tgme_widget_message_views">([^<]+)', blk)
        photo = re.search(r"tgme_widget_message_photo_wrap[^>]+background-image:url\('([^']+)'", blk)
        body = clean(text.group(1), 3000) if text else ""
        if len(body) < 40:
            continue
        first = body.split("\n")[0]
        out.append({"title": (first[:140] + "\u2026") if len(first) > 140 else first, "url": f"https://t.me/{post}",
                    "summary": body, "image": photo.group(1) if photo else None,
                    "metric": f"{views.group(1)} views" if views else None,
                    "published_at": parse_date(when.group(1)) if when else None})
    return out


# ---------------------------------------------------------------- GitHub
def resolve_token(value):
    """A token given either as a file path or as the raw token itself."""
    value = (value or "").strip()
    if not value:
        return ""
    if re.match(r"^(gh[pousr]_|github_pat_)", value):
        return value
    try:
        p = Path(value).expanduser()
        if p.is_file():
            return p.read_text().strip()
    except (OSError, ValueError):
        pass
    return value


def gh_token():
    """GitHub token from GITHUB_TOKEN or RADAR_GH_TOKEN (file path or raw token). Empty = anonymous."""
    return resolve_token(os.environ.get("GITHUB_TOKEN") or os.environ.get("RADAR_GH_TOKEN") or "")


def gh_get(url):
    tok = gh_token()
    hdr = {"Accept": "application/vnd.github+json"}
    if tok:
        hdr["Authorization"] = f"Bearer {tok}"
    return json.loads(fetch(url, headers=hdr))


def p_github_new(src):
    """Repositories created in the last 7 days with 50+ stars (GitHub search API)."""
    since = (dt.date.today() - dt.timedelta(days=7)).isoformat()
    d = gh_get(f"{src['url']}?q=created:>{since}+stars:>50&sort=stars&order=desc&per_page=50")
    out = []
    for r in d.get("items", []):
        out.append({"title": r["full_name"], "url": r.get("homepage") or r["html_url"], "summary": r.get("description") or "",
                    "metric": f"GitHub: {r['stargazers_count']}\u2605 this week", "published_at": parse_date(r.get("created_at")),
                    "raw": {"repo": r["html_url"], "language": r.get("language"), "topics": r.get("topics", [])[:8]}})
    return out


def p_github_trending(src):
    """github.com/trending: what is gaining stars right now (daily, weekly or monthly)."""
    def num(t):
        return int(re.sub(r"\D", "", t) or 0)
    out = []
    for a in fetch(src["url"]).split('<article class="Box-row">')[1:]:
        m = re.search(r'<h2[^>]*>\s*<a[^>]+href="/([^"]+)"', a)
        if not m:
            continue
        repo = m.group(1)
        d = re.search(r'<p class="col-9[^"]*"[^>]*>(.*?)</p>', a, re.S)
        lang = re.search(r'itemprop="programmingLanguage">([^<]+)', a)
        stars = re.search(r'href="/' + re.escape(repo) + r'/stargazers"[^>]*>(.*?)</a>', a, re.S)
        gained = re.search(r"([\d,]+) stars? (today|this week|this month)", a)
        total = num(" ".join(segs(stars.group(1)))) if stars else 0
        plus = num(gained.group(1)) if gained else 0
        period = {"today": "today", "this week": "this week", "this month": "this month"}.get(gained.group(2) if gained else "", "")

        def sp(n):
            return f"{n:,}".replace(",", " ")
        out.append({"title": repo, "url": f"https://github.com/{repo}", "summary": " ".join(segs(d.group(1))) if d else "",
                    "metric": f"GitHub: {sp(total)}\u2605, +{sp(plus)} {period}",
                    "raw": {"repo": repo, "language": lang.group(1).strip() if lang else None, "stars": total,
                            "gained": plus, "period": period}})
    return out


# ---------------------------------------------------------------- sites without RSS (HTML scraping)
CHROME_FALLBACKS = (
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",  # macOS default install
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
)
CHROME_NAMES = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome")


def find_chrome():
    """Chrome binary: $CHROME_PATH, then PATH lookup, then the default macOS location. None if not found."""
    env = os.environ.get("CHROME_PATH", "").strip()
    if env:
        return env
    for name in CHROME_NAMES:
        found = shutil.which(name)
        if found:
            return found
    for path in CHROME_FALLBACKS:
        if Path(path).exists():
            return path
    return None


def page(src):
    """The page as-is, or after JavaScript rendering in headless Chrome (``render: true``)."""
    if src.get("render"):
        import subprocess
        import tempfile
        chrome = find_chrome()
        if not chrome:
            raise RuntimeError("source needs headless Chrome: set CHROME_PATH")
        with tempfile.TemporaryDirectory() as prof:  # separate profile: does not disturb a running Chrome
            out = subprocess.run([chrome, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
                                  f"--user-data-dir={prof}", "--virtual-time-budget=12000",
                                  f"--user-agent={UA}", "--dump-dom", src["url"]], capture_output=True, timeout=150)
        return out.stdout.decode("utf-8", "ignore")
    return fetch(src["url"])


def segs(fragment):
    """Visible text fragments of an HTML snippet, in order."""
    return [x for x in (html.unescape(re.sub(r"\s+", " ", t)).strip() for t in re.split(r"<[^>]+>", fragment)) if x and x not in ("|", "\u00b7")]


def anchors(body, pattern):
    """{href: [text fragments of every link to this href]} in order of first appearance."""
    got = {}
    for m in re.finditer(r'<a[^>]+href="(' + pattern + r')"[^>]*>(.*?)</a>', body, re.S):
        got.setdefault(m.group(1), []).append(segs(m.group(2)))
    return got


def absu(src, href):
    return urllib.parse.urljoin(src["url"], href)


def p_fazier(src):
    out = []
    for href, texts in anchors(page(src), r"/launches/[^\"/#?]+").items():
        t = max(texts, key=len)
        if len(t) >= 2:
            out.append({"title": t[0], "url": absu(src, href), "summary": t[1], "raw": {"pricing": next((x for x in t[2:] if x in ("Free", "Freemium", "Paid")), None)}})
    return out[:60]


def p_devhunt(src):
    out = []
    for href, texts in anchors(page(src), r"/tool/[^\"/#?]+").items():
        flat = [x for t in texts for x in t if len(x) > 1 and not x.isdigit()]
        slug = href.rsplit("/", 1)[-1]
        key = re.sub(r"[^a-z0-9]", "", slug.lower())
        name = next((x for x in flat if re.sub(r"[^a-z0-9]", "", x.lower()) == key), None) or slug.replace("-", " ").title()
        desc = max((x for x in flat if x != name), key=len, default="")
        out.append({"title": name, "url": absu(src, href), "summary": desc})
    return out[:60]


def p_uneed(src):
    body = page(src)
    out = []
    for m in re.finditer(r'<a href="(/tool/[^"]+)"[^>]*aria-label="([^"]+)"', body):
        rest = [x for x in segs(body[m.end():m.end() + 2500]) if not re.match(r"^(#\d+|\d+ reviews?|Deals|>|<.*)$", x)]
        tag = next((x for x in rest[1:6] if len(x) > 15), "")
        out.append({"title": html.unescape(m.group(2)), "url": absu(src, m.group(1)), "summary": tag})
    return out[:40]


def p_tinylaunch(src):
    out = []
    for href, texts in anchors(page(src), r"/launch/[^\"/#?]+").items():
        t = max(texts, key=len)
        words = [x for x in t if not re.match(r"^(\d+|upvotes today|by|@.*)$", x)]
        if not words:
            continue
        cat = t[t.index("\u00b7") + 1] if "\u00b7" in t and t.index("\u00b7") + 1 < len(t) else None
        out.append({"title": words[0], "url": absu(src, href), "summary": max(words, key=len) if len(words) > 1 else "", "raw": {"category": cat}})
    return out[:40]


def p_name_tagline(pattern):
    """Generic scraper factory: links matching ``pattern``; first text = name, second = tagline."""
    def parse(src):
        out = []
        for href, texts in anchors(page(src), pattern).items():
            t = max(texts, key=len)
            if t:
                out.append({"title": t[0], "url": absu(src, href), "summary": t[1] if len(t) > 1 else ""})
        return out[:50]
    return parse


def p_tigg(src):
    out = []
    for art in page(src).split('<article class="pcard')[1:]:
        sg = segs(art)
        ext = re.search(r'href="(https?://[^"]+)"', art)
        code = re.search(r'href="/([a-z0-9]{6})"', art)
        if len(sg) < 5:
            continue
        title = sg[2] if len(sg[1]) <= 2 else sg[1]
        short = next((x for x in sg[3:6] if len(x) > 10), "")
        long_ = max(sg[3:7], key=len)
        out.append({"title": title, "url": ext.group(1) if ext else absu(src, "/" + code.group(1)) if code else src["url"],
                    "summary": long_ if len(long_) > len(short) else short, "raw": {"tagline": short, "tigg": code.group(1) if code else None}})
    return out[:40]


def p_yc(src):
    out = []
    for href, texts in anchors(page(src), r"/launches/[^\"#?]+").items():
        flat = [x for t in texts for x in t if not x.startswith("Open launch")]
        head = next((x for x in flat if ":" in x), flat[0] if flat else "")
        if not head:
            continue
        name, _, tag = head.partition(":")
        desc = max(flat, key=len) if flat else ""
        out.append({"title": name.strip(), "url": absu(src, href), "summary": tag.strip() + (" \u2014 " + desc if desc not in head else ""),
                    "metric": "YC Launch"})
    return out[:50]


def p_peerlist(src):
    out = []
    for href, texts in anchors(page(src), r"/[^\"/]+/project/[^\"#?]+").items():
        t = max(texts, key=len)
        if len(t) >= 2:
            out.append({"title": t[0], "url": absu(src, href), "summary": t[1], "raw": {"tags": t[-1] if "," in t[-1] else None}})
    return out[:40]


def enrich(con, src, items, limit=25):
    """Fetch the page of NEW items that have no description: meta/og description and og:image."""
    n = 0
    for it in items:
        if n >= limit or (it.get("summary") or "").strip() or not it.get("url"):
            continue
        iid = hashlib.sha1(norm_url(it["url"]).encode()).hexdigest()[:20]
        if con.execute("SELECT 1 FROM items WHERE id = ?", (iid,)).fetchone():
            continue
        try:
            b = fetch(it["url"], timeout=15)
        except Exception:  # noqa: BLE001
            continue
        n += 1
        for pat in (r'<meta[^>]+property=["\']og:description["\'][^>]+content=["\']([^"\']+)',
                    r'<meta[^>]+name=["\']description["\'][^>]+content=["\']([^"\']+)'):
            m = re.search(pat, b, re.I)
            if m:
                it["summary"] = html.unescape(m.group(1)).strip()
                break
        m = re.search(r'<meta[^>]+property=["\']og:image["\'][^>]+content=["\']([^"\']+)', b, re.I)
        if m and not it.get("image"):
            it["image"] = urllib.parse.urljoin(it["url"], html.unescape(m.group(1)))
        time.sleep(0.3)
    return n


PARSERS = {"rss": p_rss, "algolia_showhn": p_algolia_showhn, "hf": p_hf, "c7_readme": p_c7,
           "telegram": p_telegram, "github_new": p_github_new, "github_trending": p_github_trending,
           "fazier": p_fazier, "devhunt": p_devhunt, "uneed": p_uneed, "tinylaunch": p_tinylaunch, "tigg": p_tigg,
           "xinquji": p_name_tagline(r"/posts/[^\"/#?]+"), "disquiet": p_name_tagline(r"/products/[^\"/#?]+"),
           "yc": p_yc, "peerlist": p_peerlist}


# ---------------------------------------------------------------- GitHub: star snapshot
def github_snapshot(con):
    """Repos younger than 6 months with 500+ stars: one snapshot per day.

    The search API returns at most 1000 results per query, so the range is cut into 30-day windows.
    """
    today = dt.date.today()
    total = 0
    for k in range(6, 0, -1):
        a = today - dt.timedelta(days=30 * k)
        b = today - dt.timedelta(days=30 * (k - 1))
        for pg in range(1, 11):
            q = f"created:{a.isoformat()}..{b.isoformat()}+stars:>500"
            d = gh_get(f"https://api.github.com/search/repositories?q={q}&sort=stars&order=desc&per_page=100&page={pg}")
            items = d.get("items", [])
            for r in items:
                con.execute("INSERT OR REPLACE INTO gh_snapshots VALUES (?,?,?,?,?,?,?,?,?)",
                            (r["full_name"], today.isoformat(), r["stargazers_count"], r["forks_count"], r["created_at"],
                             (r.get("description") or "")[:500], r.get("homepage") or "", r.get("language") or "",
                             json.dumps(r.get("topics", [])[:10])))
            total += len(items)
            con.commit()
            time.sleep(2.2)  # search API limit: 30 requests per minute
            if len(items) < 100:
                break
    return total


# ---------------------------------------------------------------- run
def merge(con, other_path):
    """Merge items from another database (e.g. collected at home) using the same de-duplication rules."""
    o = sqlite3.connect(other_path)
    o.row_factory = sqlite3.Row
    new = 0
    for r in o.execute("SELECT * FROM items"):
        src = {k: r[k] for k in ("section", "region", "lang", "rubric", "person")}
        src["id"] = r["source_id"]
        it = {k: r[k] for k in ("title", "url", "summary", "image", "author", "metric", "published_at", "region", "lang")}
        it["raw"] = json.loads(r["raw"] or "{}")
        new += upsert(con, src, it)
    for r in o.execute("SELECT source_id, started, finished, status, found, new_items, error FROM collector_runs"):
        con.execute("INSERT INTO collector_runs (source_id, started, finished, status, found, new_items, error) VALUES (?,?,?,?,?,?,?)", tuple(r))
    con.commit()
    print(f"merged from {other_path}: {new} new")


def backfill(con, source_id):
    """Fill missing description/image of already stored items of one source (nothing is deleted)."""
    rows = con.execute("SELECT id, url FROM items WHERE source_id = ? AND (summary IS NULL OR summary = '')", (source_id,)).fetchall()
    done = 0
    for iid, url in rows[:200]:
        try:
            b = fetch(url, timeout=15)
        except Exception:  # noqa: BLE001
            continue
        m = re.search(r'<meta[^>]+(?:property=["\']og:description["\']|name=["\']description["\'])[^>]+content=["\']([^"\']+)', b, re.I)
        img = re.search(r'<meta[^>]+property=["\']og:image["\'][^>]+content=["\']([^"\']+)', b, re.I)
        if m:
            con.execute("UPDATE items SET summary = ?, image = COALESCE(image, ?) WHERE id = ?",
                        (html.unescape(m.group(1)).strip()[:2000], urllib.parse.urljoin(url, html.unescape(img.group(1))) if img else None, iid))
            done += 1
        time.sleep(0.3)
    con.commit()
    print(f"backfill {source_id}: filled {done} of {len(rows)}")


def load_sources(path=None):
    path = Path(path or os.environ.get("RADAR_SOURCES") or DEFAULT_SOURCES).expanduser()
    return json.loads(path.read_text(encoding="utf-8"))


def run(args):
    sources = load_sources(args.sources)
    con = db_connect(args.db)
    if args.merge:
        merge(con, args.merge)
        return
    if args.backfill:
        backfill(con, args.backfill)
        return
    if args.github:
        t0 = NOW()
        try:
            n = github_snapshot(con)
            con.execute("INSERT INTO collector_runs (source_id, started, finished, status, found, new_items) VALUES (?,?,?,?,?,?)",
                        ("github_snapshot", t0, NOW(), "ok", n, n))
            print(f"github_snapshot: {n} repositories")
        except Exception as e:  # noqa: BLE001
            con.execute("INSERT INTO collector_runs (source_id, started, finished, status, error) VALUES (?,?,?,?,?)",
                        ("github_snapshot", t0, NOW(), "error", str(e)[:500]))
            print("github_snapshot: ERROR", e)
        con.commit()
        return
    only = set(filter(None, (args.only or "").split(",")))
    for src in sources:
        if only and src["id"] not in only:
            continue
        if not only and src.get("where", "any") != args.where:
            continue
        t0 = NOW()
        try:
            try:
                found = PARSERS[src["kind"]](src)
            except urllib.error.URLError as e:
                if getattr(e, "code", None):  # HTTP error (403 etc.): retrying will not help
                    raise
                time.sleep(3)
                found = PARSERS[src["kind"]](src)
            if src.get("enrich"):
                enrich(con, src, found)
            new = sum(1 for it in found if upsert(con, src, it))
            con.execute("INSERT INTO collector_runs (source_id, started, finished, status, found, new_items) VALUES (?,?,?,?,?,?)",
                        (src["id"], t0, NOW(), "ok", len(found), new))
            print(f"{src['id']:<24} found {len(found):>3}, new {new:>3}")
        except Exception as e:  # noqa: BLE001
            con.execute("INSERT INTO collector_runs (source_id, started, finished, status, error) VALUES (?,?,?,?,?)",
                        (src["id"], t0, NOW(), "error", f"{type(e).__name__}: {e}"[:500]))
            print(f"{src['id']:<24} ERROR {type(e).__name__}: {e}"[:160])
            if args.verbose:
                traceback.print_exc()
        con.commit()
        time.sleep(0.4)


def build_parser():
    ap = argparse.ArgumentParser(description="Trend Radar collector")
    ap.add_argument("--db", default=os.environ.get("RADAR_DB") or DEFAULT_DB, help="SQLite path (env RADAR_DB)")
    ap.add_argument("--sources", help="sources JSON file (env RADAR_SOURCES, default collector/sources.json)")
    ap.add_argument("--only", help="comma-separated source ids (ignores the 'where' filter)")
    ap.add_argument("--where", default="any", choices=["any", "local", "off"],
                    help="which sources to run: 'any' (default), 'local' (block datacenter IPs) or 'off' (broken)")
    ap.add_argument("--github", action="store_true", help="take the daily GitHub star snapshot")
    ap.add_argument("--merge", help="merge items from another database (collected at home)")
    ap.add_argument("--backfill", help="fill missing descriptions of stored items of this source id")
    ap.add_argument("-v", "--verbose", action="store_true")
    return ap


if __name__ == "__main__":
    run(build_parser().parse_args())
