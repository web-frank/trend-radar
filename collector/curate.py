#!/usr/bin/env python3
"""Trend Radar curation: turn collected items into swipeable cards and upload them to the app.

The default pipeline needs no LLM. Items from the local SQLite database are scored by freshness,
source weight, topic weights, boost keywords and popularity metrics (see ``config/interests.example.yaml``),
filtered by stopwords, and turned into cards. If ``LLM_API_KEY`` is set, an optional LLM step translates /
summarises candidates and adds a novelty score before the final selection.

Subcommands::

    curate.py prepare            # DB -> work/candidates-YYYY-MM-DD.json   (scored, filtered candidates)
    curate.py select             # candidates -> work/cards-YYYY-MM-DD.json (top N per feed, optional LLM)
    curate.py upload CARDS.json  # validate + POST to the app API, mark items as used
    curate.py run                # prepare + select + upload in one go (add --dry-run to skip the upload)

Environment variables:

    RADAR_DB          SQLite database written by collect.py (default: <project>/data/radar.db)
    RADAR_INTERESTS   interests file, YAML or JSON (default: config/interests.yaml, else the .example file)
    RADAR_WORK        work directory for candidates/cards (default: <project>/work)
    API_BASE          app API base URL, e.g. https://radar.example.com/api   (upload only)
    API_TOKEN         bearer token accepted by the app API                    (upload only)
    LLM_API_KEY       enables the optional LLM step
    LLM_PROVIDER      anthropic | openai-compatible          (default: anthropic)
    LLM_MODEL         model name                             (default depends on the provider)
    LLM_BASE_URL      base URL for openai-compatible servers (default: https://api.openai.com/v1)
    RADAR_FETCH_IMAGES  set to 1 to download card images with fetch_images.py before uploading
    RADAR_IMG_DIR       where fetch_images.py stores images (default: <project>/app/data/img)
"""
import argparse
import datetime as dt
import json
import math
import os
import re
import sqlite3
import ssl
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SECTIONS = ("temka", "news", "trend", "repo")

DEFAULT_PER_SOURCE_CAP = {"temka": 6, "news": 6, "trend": 4, "repo": 30}
DEFAULT_LIMIT = 12
DEFAULT_HALF_LIFE_H = 36.0

# fields every card type must have before it is uploaded
REQUIRED = {
    "temka": ["id", "title", "what", "problem", "audience", "categories", "region", "repeat", "ru", "source", "url", "created_at", "reason", "scores"],
    "news": ["id", "title", "summary", "rubric", "importance", "platform", "kind", "for", "urgency", "source", "url", "created_at", "reason", "scores"],
    "trend": ["id", "person", "about", "platform", "title", "post", "insight", "topics", "source", "url", "created_at", "reason", "scores"],
    "repo": ["id", "title", "repo", "what", "stars", "gained", "why", "lesson", "idea", "topics", "source", "url", "created_at", "reason", "scores"],
    # Reflection-tab cards. The collector never makes these: an agent (or you) may upload them by hand, and they are
    # always optional. The API accepts them, so they only need the fields the app cannot render without.
    "insight": ["id", "title", "text"],
    "sales": ["id", "title", "text"],
    "self": ["id", "title", "text"],
    "fear": ["id", "title"],
    "quote": ["id", "text", "author"],
    "great": ["id", "title", "text"],
}

try:
    import certifi
    CTX = ssl.create_default_context(cafile=certifi.where())
except Exception:  # noqa: BLE001
    CTX = ssl.create_default_context()
OPENER = urllib.request.build_opener(urllib.request.HTTPSHandler(context=CTX))


# ---------------------------------------------------------------- config
def default_db():
    return os.environ.get("RADAR_DB") or str(ROOT / "data" / "radar.db")


def work_dir():
    return Path(os.environ.get("RADAR_WORK") or ROOT / "work")


def find_interests_path(explicit=None):
    cands = [explicit, os.environ.get("RADAR_INTERESTS"), ROOT / "config" / "interests.yaml",
             ROOT / "config" / "interests.yml", ROOT / "config" / "interests.json", ROOT / "config" / "interests.example.yaml"]
    for c in cands:
        if c and Path(c).expanduser().is_file():
            return Path(c).expanduser()
    raise SystemExit("interests file not found: copy config/interests.example.yaml to config/interests.yaml")


def load_interests(path=None):
    """Read the interests config (YAML needs PyYAML; JSON works without it)."""
    p = find_interests_path(path)
    text = p.read_text(encoding="utf-8")
    if p.suffix == ".json":
        return json.loads(text)
    try:
        import yaml
    except ImportError:
        raise SystemExit("PyYAML is required for YAML interests (pip install pyyaml) or use a .json interests file")
    return yaml.safe_load(text) or {}


def load_sources(path=None):
    p = Path(path or os.environ.get("RADAR_SOURCES") or HERE / "sources.json")
    try:
        return {s["id"]: s for s in json.loads(p.read_text(encoding="utf-8"))}
    except OSError:
        return {}


# ---------------------------------------------------------------- scoring (no LLM)
def kw_regex(words):
    """One case-insensitive regex for a list of words/phrases. Short words must match whole words."""
    parts = []
    for w in words or []:
        w = str(w).strip()
        if not w:
            continue
        tail = r"(?!\w)" if len(w) <= 3 else r"\w*"
        parts.append(r"(?<!\w)" + re.escape(w) + tail)
    return re.compile("|".join(parts), re.I) if parts else None


class Scorer:
    """Ranks items by freshness x source weight x topic weight x keyword boost x popularity."""

    def __init__(self, interests, now=None):
        self.cfg = interests or {}
        self.now = now or dt.datetime.now(dt.timezone.utc)
        self.half_life = float(self.cfg.get("freshness_half_life_hours") or DEFAULT_HALF_LIFE_H)
        self.source_w = self.cfg.get("source_weights") or {}
        self.region_w = self.cfg.get("region_weights") or {}
        self.stop = kw_regex(self.cfg.get("stopwords"))
        self.boost = kw_regex(self.cfg.get("boost_keywords"))
        self.topics = []
        for t in self.cfg.get("topics") or []:
            rx = kw_regex(t.get("keywords"))
            if rx:
                self.topics.append((t["id"], float(t.get("weight", 1.0)), rx))

    def is_noise(self, text):
        return bool(self.stop and self.stop.search(text))

    def match_topics(self, text):
        return [(tid, w) for tid, w, rx in self.topics if rx.search(text)]

    def freshness(self, it):
        when = parse_iso(it.get("published_at")) or parse_iso(it.get("first_seen")) or self.now
        age_h = max(0.0, (self.now - when).total_seconds() / 3600)
        return 0.5 ** (age_h / self.half_life)

    def score(self, it):
        """Return (score, details) where details explain the ranking (stored as the card's ``reason``)."""
        text = f"{it.get('title') or ''} {it.get('summary') or ''}"
        fresh = self.freshness(it)
        sw = float(self.source_w.get(it.get("source_id"), 1.0))
        matched = self.match_topics(text)
        topic_f = (max(w for _, w in matched) * (1 + 0.08 * (len(matched) - 1))) if matched else 0.85
        boost_hits = len(set(m.group(0).lower() for m in self.boost.finditer(text))) if self.boost else 0
        boost_f = 1 + min(0.45, 0.15 * boost_hits)
        pop = popularity(it.get("metric"), it.get("raw"))
        pop_f = 1 + min(0.5, math.log10(1 + pop) / 8)
        seen = it.get("sources") or []
        multi_f = 1 + min(0.45, 0.15 * (len(seen) - 1))
        reg_f = float(self.region_w.get(it.get("region"), 1.0))
        total = fresh * sw * topic_f * boost_f * pop_f * multi_f * reg_f
        return total, {"fresh": round(fresh, 3), "source": sw, "topics": [t for t, _ in matched],
                       "boost_hits": boost_hits, "popularity": pop, "sources": len(seen) or 1}


def parse_iso(s):
    if not s:
        return None
    try:
        d = dt.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)


def popularity(metric, raw=None):
    """Largest number in a metric string such as 'HN: 120 pts', 'GitHub: 12 345★, +1 234 today', '4.2K views'."""
    if isinstance(raw, dict) and raw.get("gained"):
        return int(raw["gained"])
    if not metric:
        return 0
    s = re.sub(r"(?<=\d)[ ,](?=\d{3}\b)", "", str(metric))
    best = 0
    for num, suf in re.findall(r"(\d+(?:\.\d+)?)\s*([KkMm])?(?![a-zA-Z])", s):
        v = float(num) * {"k": 1e3, "m": 1e6}.get((suf or "").lower(), 1)
        best = max(best, v)
    return int(best)


def short(t, n):
    t = re.sub(r"\s+", " ", t or "").strip()
    return t if len(t) <= n else t[: n - 1] + "\u2026"


# ---------------------------------------------------------------- prepare
def row_to_item(r):
    d = dict(r)
    d["sources"] = json.loads(d.get("sources") or "[]")
    d["raw"] = json.loads(d.get("raw") or "{}")
    return d


def prepare(db_path, interests, days=2, per=110, now=None, sources=None):
    """Read fresh, unused items from SQLite and return scored candidates per feed."""
    now = now or dt.datetime.now(dt.timezone.utc)
    since = (now - dt.timedelta(days=days)).isoformat()
    scorer = Scorer(interests, now)
    caps = {**DEFAULT_PER_SOURCE_CAP, **(interests.get("per_source_cap") or {})}
    sources = sources if sources is not None else load_sources()
    con = sqlite3.connect(str(db_path))
    con.row_factory = sqlite3.Row
    out = {"made_at": now.isoformat(timespec="seconds"), "since": since, "sections": {}}
    for sec in SECTIONS:
        rows = con.execute(
            "SELECT * FROM items WHERE section = ? AND status = 'new' AND COALESCE(published_at, first_seen) >= ? "
            "ORDER BY COALESCE(published_at, first_seen) DESC LIMIT 3000", (sec, since)).fetchall()
        scored, total = [], len(rows)
        for it in map(row_to_item, rows):
            text = f"{it['title']} {it.get('summary') or ''}"
            if scorer.is_noise(text):
                continue
            score, why = scorer.score(it)
            if score <= 0:  # muted source (weight 0)
                continue
            src = sources.get(it["source_id"], {})
            scored.append({
                "id": it["id"], "src": it["source_id"], "source": src.get("name") or it["source_id"],
                "region": it["region"], "lang": it["lang"], "rubric": it.get("rubric"), "person": it.get("person"),
                "avatar_x": src.get("avatar_x"), "kind": src.get("kind"),
                "title": short(it["title"], 160), "text": short(it.get("summary"), 420 if sec == "trend" else 300),
                "url": it["url"], "image": it.get("image"), "metric": it.get("metric"), "seen": it["seen_count"],
                "date": (it.get("published_at") or it["first_seen"])[:10], "author": it.get("author"),
                "raw": it["raw"], "score": round(score, 4), "why": why})
        scored.sort(key=lambda x: x["score"], reverse=True)
        per_source, picked = {}, []
        for c in scored:  # cap per source so big feeds do not drown the others
            per_source[c["src"]] = per_source.get(c["src"], 0) + 1
            if per_source[c["src"]] <= caps.get(sec, 6):
                picked.append(c)
        out["sections"][sec] = picked[:per]
        print(f"{sec}: fresh {total}, after filter {len(scored)}, candidates {len(out['sections'][sec])}")
    con.close()
    return out


# ---------------------------------------------------------------- optional LLM step
def llm_enabled():
    return bool(os.environ.get("LLM_API_KEY"))


def http_json(url, payload, headers, timeout=120):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), method="POST",
                                 headers={"Content-Type": "application/json", **headers})
    with OPENER.open(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def llm_complete(system, user):
    """One completion via Anthropic or an OpenAI-compatible endpoint. Returns the text."""
    key = os.environ["LLM_API_KEY"]
    provider = os.environ.get("LLM_PROVIDER", "anthropic").lower()
    if provider == "anthropic":
        model = os.environ.get("LLM_MODEL") or "claude-3-5-haiku-latest"
        base = (os.environ.get("LLM_BASE_URL") or "https://api.anthropic.com").rstrip("/")
        d = http_json(f"{base}/v1/messages", {"model": model, "max_tokens": 4096, "system": system,
                                              "messages": [{"role": "user", "content": user}]},
                      {"x-api-key": key, "anthropic-version": "2023-06-01"})
        return "".join(b.get("text", "") for b in d.get("content", []))
    if provider in ("openai-compatible", "openai"):
        model = os.environ.get("LLM_MODEL") or "gpt-4o-mini"
        base = (os.environ.get("LLM_BASE_URL") or "https://api.openai.com/v1").rstrip("/")
        d = http_json(f"{base}/chat/completions", {"model": model, "temperature": 0.2,
                                                   "messages": [{"role": "system", "content": system},
                                                                {"role": "user", "content": user}]},
                      {"Authorization": f"Bearer {key}"})
        return d["choices"][0]["message"]["content"]
    raise SystemExit(f"unknown LLM_PROVIDER: {provider} (use anthropic or openai-compatible)")


def extract_json(text):
    """Parse the first JSON array/object found in an LLM reply (it may be wrapped in prose or code fences)."""
    text = re.sub(r"^```(?:json)?|```$", "", (text or "").strip(), flags=re.M).strip()
    for opener, closer in (("[", "]"), ("{", "}")):
        i, j = text.find(opener), text.rfind(closer)
        if i != -1 and j > i:
            try:
                return json.loads(text[i:j + 1])
            except ValueError:
                continue
    return None


def llm_enrich(section, cands, interests, batch=20):
    """Ask the LLM to translate/summarise candidates and rate novelty and relevance. Mutates candidates."""
    lang = interests.get("language", "en")
    topics = ", ".join(t["id"] for t in interests.get("topics") or [])
    system = (f"You curate a personal trend feed. Reply with a JSON array only. For every input item return an object: "
              f'{{"id": same id, "title": title in language "{lang}" (max 120 chars), "summary": 1-2 sentence summary in '
              f'language "{lang}", "novelty": 1-5 (5 = genuinely new idea, 1 = routine/old news), "relevance": 1-5 '
              f'relevance to the reader interests: {topics or "general tech and business"}, "topics": up to 3 short tags, '
              f'"why": one sentence on why this is worth a look}}. Never invent facts that are not in the input.')
    for i in range(0, len(cands), batch):
        chunk = cands[i:i + batch]
        payload = [{"id": c["id"], "title": c["title"], "text": c["text"], "metric": c.get("metric"), "source": c["source"]} for c in chunk]
        try:
            data = extract_json(llm_complete(system, json.dumps(payload, ensure_ascii=False)))
        except (urllib.error.URLError, OSError, KeyError, ValueError) as e:
            print(f"  LLM batch failed ({type(e).__name__}: {e}); keeping heuristic scores")
            continue
        by_id = {d.get("id"): d for d in data or [] if isinstance(d, dict)}
        for c in chunk:
            d = by_id.get(c["id"])
            if not d:
                continue
            c["llm"] = {"novelty": clamp(d.get("novelty"), 1, 5, 3), "relevance": clamp(d.get("relevance"), 1, 5, 3),
                        "topics": [str(t) for t in (d.get("topics") or [])][:3], "why": short(str(d.get("why") or ""), 200)}
            if d.get("title"):
                c["title"] = short(str(d["title"]), 160)
            if d.get("summary"):
                c["text"] = short(str(d["summary"]), 420)
            c["score"] = round(c["score"] * (0.4 + 0.1 * c["llm"]["novelty"] + 0.1 * c["llm"]["relevance"]), 4)
    return cands


def clamp(v, lo, hi, default):
    try:
        return max(lo, min(hi, int(round(float(v)))))
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------- select + cards
def limit_for(interests, section):
    lim = interests.get("daily_limit", DEFAULT_LIMIT)
    if isinstance(lim, dict):
        return int(lim.get(section, DEFAULT_LIMIT))
    return int(lim)


def region_label(interests, code):
    return (interests.get("regions") or {}).get(code) or code or "world"


def build_card(section, c, interests, rank_pct, now_iso):
    """Build one card from a candidate. Fields the heuristics cannot know are filled with an em dash."""
    llm = c.get("llm") or {}
    topics = llm.get("topics") or c["why"]["topics"] or []
    novelty = llm.get("novelty") or clamp(1 + 4 * rank_pct, 1, 5, 3)
    d = c["why"]
    reason = llm.get("why") or (f"score {c['score']:.2f}: fresh {d['fresh']:.2f}, "
                                f"topics {', '.join(d['topics']) or 'none'}, popularity {d['popularity']}, "
                                f"{d['sources']} source(s)")
    base = {"id": f"it-{c['id']}", "type": section, "title": c["title"], "source": c["source"], "url": c["url"],
            "created_at": now_iso, "reason": reason, "lang": c.get("lang"), "metric": c.get("metric"),
            "scores": {"new_world": novelty, "new_me": clamp(2 + len(d["topics"]), 1, 5, 3), "unusual": 3}}
    if c.get("image"):
        base["image"] = c["image"]
    text = c.get("text") or "\u2014"
    if section == "temka":
        base.update({"what": text, "problem": "\u2014", "audience": "\u2014", "categories": topics or [c["source"]],
                     "region": region_label(interests, c.get("region")), "repeat": 3, "ru": "\u2014"})
    elif section == "news":
        base.update({"summary": text, "rubric": c.get("rubric") or c["source"], "importance": clamp(novelty, 1, 5, 3),
                     "platform": c["source"], "kind": "news", "for": ", ".join(topics) or "\u2014", "urgency": "normal"})
    elif section == "trend":
        base.update({"person": c.get("person") or c.get("author") or c["source"], "about": c["source"],
                     "platform": {"telegram": "Telegram", "rss": "Blog"}.get(c.get("kind"), c.get("kind") or "Web"),
                     "post": text, "insight": "\u2014", "topics": topics or [c["source"]]})
    elif section == "repo":
        raw = c.get("raw") or {}
        base.update({"repo": raw.get("repo") or c["title"], "what": text, "stars": int(raw.get("stars") or popularity(c.get("metric"))),
                     "gained": int(raw.get("gained") or 0), "period": raw.get("period") or "",
                     "why": c.get("metric") or "\u2014", "lesson": "\u2014", "idea": "\u2014",
                     "topics": topics or [t for t in [raw.get("language")] if t] or [c["source"]]})
        if raw.get("language"):
            base["lang"] = raw["language"]
    return base


def select(cands, interests, use_llm=None, limit=None, now=None):
    """Pick the top N candidates per feed (optionally LLM-reranked) and build cards. Returns the cards file dict."""
    use_llm = llm_enabled() if use_llm is None else use_llm
    now_iso = (now or dt.datetime.now(dt.timezone.utc)).isoformat(timespec="seconds")
    cards = []
    for sec in SECTIONS:
        items = list((cands.get("sections") or {}).get(sec) or [])
        n = limit or limit_for(interests, sec)
        if use_llm and items:
            pool = items[: max(n * 3, n)]
            print(f"{sec}: LLM step on {len(pool)} candidates")
            llm_enrich(sec, pool, interests)
            items = sorted(pool, key=lambda x: x["score"], reverse=True)
        top = items[:n]
        for i, c in enumerate(top):
            pct = 1 - i / max(1, len(top) - 1) if len(top) > 1 else 1.0
            cards.append(build_card(sec, c, interests, pct, now_iso))
        print(f"{sec}: selected {len(top)}")
    return {"made_at": now_iso, "llm": bool(use_llm), "cards": cards}


# ---------------------------------------------------------------- upload
def validate(cards):
    """Return a list of (card id, missing fields). Empty list = all cards are complete."""
    bad = []
    for c in cards:
        if c.get("type") and c["type"] not in REQUIRED:   # the API would skip it silently
            bad.append((c.get("id"), [f"type={c['type']!r}"]))
            continue
        miss = [f for f in REQUIRED.get(c.get("type"), ["id", "type"]) if c.get(f) in (None, "", [])]
        if miss and not (c.get("type") == "temka" and miss == ["url"]):
            bad.append((c.get("id"), miss))
    return bad


def api_call(method, path, body=None):
    base, token = os.environ.get("API_BASE", "").rstrip("/"), os.environ.get("API_TOKEN", "")
    if not base or not token:
        raise SystemExit("API_BASE and API_TOKEN must be set for upload (or use --dry-run)")
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    req = urllib.request.Request(f"{base}/{path}", data=data, method=method,
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    with OPENER.open(req, timeout=120) as r:
        return json.loads(r.read().decode())


def run_fetch_images(cards_path):
    """Optional: download/convert card images into the app's image folder (needs Pillow)."""
    img_dir = os.environ.get("RADAR_IMG_DIR") or str(ROOT / "app" / "data" / "img")
    r = subprocess.run([sys.executable, str(HERE / "fetch_images.py"), str(cards_path), img_dir])
    if r.returncode:
        print("fetch_images.py failed; continuing with remote image URLs")


def mark_local(db_path, cards):
    con = sqlite3.connect(str(db_path))
    n = 0
    for c in cards:
        if c["id"].startswith("it-"):
            n += con.execute("UPDATE items SET status = 'used', card_id = ? WHERE id = ?", (c["id"], c["id"][3:])).rowcount
    con.commit()
    con.close()
    return n


def upload(cards_path, db_path, keep_demo=False, dry_run=False, images=None):
    path = Path(cards_path).resolve()
    data = json.loads(path.read_text(encoding="utf-8"))
    cards = data["cards"]
    bad = validate(cards)
    if bad:
        print("NOT UPLOADING - missing fields:")
        for b in bad:
            print("  ", b)
        raise SystemExit(1)
    if images if images is not None else os.environ.get("RADAR_FETCH_IMAGES") == "1":
        run_fetch_images(path)
        cards = json.loads(path.read_text(encoding="utf-8"))["cards"]
    types = sorted({c["type"] for c in cards})
    if dry_run:
        print(f"dry run: would upload {len(cards)} cards ({', '.join(types)}); nothing sent")
        return
    res = api_call("POST", "cards", {"cards": cards, "replace_demo_types": [] if keep_demo else types})
    print("uploaded:", res)
    print("marked locally:", mark_local(db_path, cards))
    marks = [{"id": c["id"][3:], "status": "used", "card_id": c["id"]} for c in cards if c["id"].startswith("it-")]
    try:
        print("marked remotely:", api_call("POST", "items/mark", {"marks": marks}))
    except (urllib.error.URLError, OSError, ValueError) as e:
        print(f"remote marking skipped ({type(e).__name__}: {e})")


# ---------------------------------------------------------------- CLI
def today():
    return dt.date.today().isoformat()


def cmd_prepare(a):
    interests = load_interests(a.interests)
    out = prepare(a.db, interests, days=a.days, per=a.per)
    work_dir().mkdir(parents=True, exist_ok=True)
    path = Path(a.out) if a.out else work_dir() / f"candidates-{today()}.json"
    path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"-> {path}  ({path.stat().st_size // 1024} KB)")
    return path


def cmd_select(a, cands_path=None):
    interests = load_interests(a.interests)
    src = Path(a.input or cands_path or work_dir() / f"candidates-{today()}.json")
    out = select(json.loads(src.read_text(encoding="utf-8")), interests, use_llm=False if a.no_llm else None, limit=a.limit)
    path = Path(a.out) if a.out else work_dir() / f"cards-{today()}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"-> {path}  ({len(out['cards'])} cards)")
    return path


def cmd_upload(a, cards_path=None):
    path = a.cards if getattr(a, "cards", None) else cards_path
    if not path:
        raise SystemExit("usage: curate.py upload CARDS.json")
    upload(path, a.db, keep_demo=a.keep_demo, dry_run=a.dry_run, images=True if a.images else None)


def build_parser():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--db", default=default_db(), help="SQLite database (env RADAR_DB)")
    common.add_argument("--interests", help="interests YAML/JSON (env RADAR_INTERESTS)")
    ap = argparse.ArgumentParser(description="Trend Radar curation (options go after the subcommand)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("prepare", parents=[common], help="score items from SQLite into a candidates file")
    p.add_argument("--days", type=int, default=2, help="look back this many days")
    p.add_argument("--per", type=int, default=110, help="max candidates per feed")
    p.add_argument("--out")

    s = sub.add_parser("select", parents=[common], help="pick top cards from candidates (optional LLM)")
    s.add_argument("--input", help="candidates file (default: today's)")
    s.add_argument("--out")
    s.add_argument("--limit", type=int, help="cards per feed (overrides daily_limit)")
    s.add_argument("--no-llm", action="store_true", help="skip the LLM step even if LLM_API_KEY is set")

    u = sub.add_parser("upload", parents=[common], help="upload a cards file to the app API")
    u.add_argument("cards", nargs="?")
    u.add_argument("--keep-demo", action="store_true")
    u.add_argument("--dry-run", action="store_true", help="validate only, send nothing")
    u.add_argument("--images", action="store_true", help="run fetch_images.py first")

    r = sub.add_parser("run", parents=[common], help="prepare + select + upload")
    r.add_argument("--days", type=int, default=2)
    r.add_argument("--per", type=int, default=110)
    r.add_argument("--limit", type=int)
    r.add_argument("--no-llm", action="store_true")
    r.add_argument("--keep-demo", action="store_true")
    r.add_argument("--dry-run", action="store_true", help="do everything except the upload")
    r.add_argument("--images", action="store_true")
    r.add_argument("--out")
    r.add_argument("--input")
    return ap


def main(argv=None):
    a = build_parser().parse_args(argv)
    if a.cmd == "prepare":
        cmd_prepare(a)
    elif a.cmd == "select":
        cmd_select(a)
    elif a.cmd == "upload":
        cmd_upload(a)
    elif a.cmd == "run":
        a.out = None
        cands = cmd_prepare(a)
        a.input = None
        cards = cmd_select(a, cands)
        a.cards = None
        cmd_upload(a, cards)


if __name__ == "__main__":
    main()
