"""Curation tests: scoring, selection, card validation, optional LLM step (mocked), upload dry run. No network."""
import datetime as dt
import json

import pytest

import collect
import curate

NOW = dt.datetime(2026, 1, 6, 12, 0, tzinfo=dt.timezone.utc)

INTERESTS = {
    "language": "en",
    "regions": {"world": "World", "ru": "Russia"},
    "daily_limit": 2,
    "freshness_half_life_hours": 24,
    "topics": [{"id": "ai", "weight": 1.5, "keywords": ["ai", "llm", "agent"]}],
    "boost_keywords": ["open-source"],
    "stopwords": ["webinar", "hiring"],
    "source_weights": {"loved": 1.5, "muted": 0},
    "per_source_cap": {"temka": 2},
}


def iso(hours_ago):
    return (NOW - dt.timedelta(hours=hours_ago)).isoformat()


def add(con, source_id, title, summary="", hours_ago=1, section="temka", url=None, metric=None, raw=None):
    src = {"id": source_id, "section": section, "region": "world", "lang": "en"}
    it = {"title": title, "url": url or f"https://example.com/{abs(hash(title))}", "summary": summary,
          "published_at": iso(hours_ago), "metric": metric, "raw": raw}
    assert collect.upsert(con, src, it)


@pytest.fixture
def db(tmp_path):
    path = tmp_path / "radar.db"
    con = collect.db_connect(path)
    yield con, path
    con.close()


# ---------------------------------------------------------------- scoring
def test_popularity_parsing():
    assert curate.popularity("HN: 128 pts, 37 comments") == 128
    assert curate.popularity("GitHub: 12 345\u2605, +1 500 today") == 12345
    assert curate.popularity("12.3K views") == 12300
    assert curate.popularity(None) == 0
    assert curate.popularity("x", {"gained": 77}) == 77


def test_fresh_beats_stale_and_topic_beats_plain():
    s = curate.Scorer(INTERESTS, NOW)
    fresh, _ = s.score({"title": "Plain thing", "summary": "", "published_at": iso(1), "source_id": "x"})
    stale, _ = s.score({"title": "Plain thing", "summary": "", "published_at": iso(72), "source_id": "x"})
    topical, details = s.score({"title": "New LLM agent", "summary": "", "published_at": iso(1), "source_id": "x"})
    assert fresh > stale
    assert topical > fresh and details["topics"] == ["ai"]


def test_short_keywords_match_whole_words_only():
    s = curate.Scorer(INTERESTS, NOW)
    assert s.match_topics("A fair air of aiming") == []
    assert [t for t, _ in s.match_topics("an AI tool")] == ["ai"]
    assert [t for t, _ in s.match_topics("many agents")] == ["ai"]  # long keywords match word endings


def test_source_weight_and_boost_keyword():
    s = curate.Scorer(INTERESTS, NOW)
    base = {"title": "Thing", "summary": "", "published_at": iso(1)}
    assert s.score({**base, "source_id": "loved"})[0] > s.score({**base, "source_id": "other"})[0]
    assert s.score({**base, "title": "An open-source thing", "source_id": "o"})[0] > s.score({**base, "source_id": "o"})[0]


def test_stopwords():
    s = curate.Scorer(INTERESTS, NOW)
    assert s.is_noise("Join our free Webinar today")
    assert not s.is_noise("Show HN: my project")


# ---------------------------------------------------------------- prepare / select
def test_prepare_filters_ranks_and_caps(db):
    con, path = db
    add(con, "a", "LLM agent framework released", hours_ago=2)
    add(con, "a", "Another plain launch", hours_ago=2)
    add(con, "a", "Third plain launch from same source", hours_ago=2)  # over the per-source cap of 2
    add(con, "a", "Free webinar about growth", hours_ago=1)  # stopword
    add(con, "muted", "Muted source item", hours_ago=1)  # weight 0
    add(con, "a", "Ancient item that is too old", hours_ago=24 * 10)  # outside the window
    con.commit()
    out = curate.prepare(path, INTERESTS, days=2, per=50, now=NOW, sources={"a": {"name": "Source A"}})
    titles = [c["title"] for c in out["sections"]["temka"]]
    assert titles[0] == "LLM agent framework released"
    assert len(titles) == 2
    assert not {"Free webinar about growth", "Muted source item", "Ancient item that is too old"} & set(titles)
    assert out["sections"]["temka"][0]["source"] == "Source A"
    assert out["sections"]["news"] == []


def test_select_builds_valid_cards_for_every_feed(db):
    con, path = db
    add(con, "a", "LLM agent framework released", "Does things", section="temka")
    add(con, "b", "Search engine news roundup", "Roundup", section="news")
    add(con, "c", "My thoughts on small models", "Long post body", section="trend")
    add(con, "gh", "acme/rocket", "A rocket", section="repo", metric="GitHub: 12 345\u2605, +1 500 today",
        raw={"repo": "acme/rocket", "language": "Python", "stars": 12345, "gained": 1500, "period": "today"})
    con.commit()
    cands = curate.prepare(path, INTERESTS, now=NOW, sources={"c": {"name": "Blog C", "kind": "rss"}})
    out = curate.select(cands, INTERESTS, use_llm=False, now=NOW)
    cards = out["cards"]
    assert {c["type"] for c in cards} == {"temka", "news", "trend", "repo"}
    assert curate.validate(cards) == []
    assert all(c["id"].startswith("it-") for c in cards)
    repo = next(c for c in cards if c["type"] == "repo")
    assert repo["stars"] == 12345 and repo["gained"] == 1500 and repo["lang"] == "Python"
    temka = next(c for c in cards if c["type"] == "temka")
    assert temka["region"] == "World" and temka["categories"] == ["ai"]


def test_select_respects_limit(db):
    con, path = db
    for i in range(6):
        add(con, f"s{i}", f"Distinct headline number {i}", section="news")
    con.commit()
    cands = curate.prepare(path, INTERESTS, now=NOW)
    assert len(curate.select(cands, INTERESTS, use_llm=False)["cards"]) == INTERESTS["daily_limit"]
    assert len(curate.select(cands, INTERESTS, use_llm=False, limit=4)["cards"]) == 4


def test_validate_reports_missing_fields():
    bad = curate.validate([{"id": "it-1", "type": "news", "title": "x"}])
    assert bad and bad[0][0] == "it-1" and "summary" in bad[0][1]
    # optional Reflection cards (never generated by the collector) are accepted when they carry the basics
    assert curate.validate([{"type": "insight", "id": "i1", "title": "x", "text": "y"}, {"type": "fear", "id": "f1", "title": "x"}]) == []
    assert curate.validate([{"type": "quote", "id": "q1"}]) == [("q1", ["text", "author"])]
    assert curate.validate([{"type": "work", "id": "w1"}]) == [("w1", ["type='work'"])]   # types the API does not accept
    assert curate.validate([{"title": "no type"}]) == [(None, ["id", "type"])]


# ---------------------------------------------------------------- optional LLM step
def test_extract_json_handles_fences_and_prose():
    assert curate.extract_json('Sure!\n```json\n[{"id": "1"}]\n```') == [{"id": "1"}]
    assert curate.extract_json("no json here") is None


def test_llm_enrich_translates_and_reranks(monkeypatch, db):
    con, path = db
    add(con, "a", "Boring headline one", section="news")
    add(con, "b", "Surprising headline two", section="news")
    con.commit()
    cands = curate.prepare(path, INTERESTS, now=NOW)
    ids = {c["title"]: c["id"] for c in cands["sections"]["news"]}

    def fake_llm(system, user):
        return json.dumps([
            {"id": ids["Boring headline one"], "title": "Translated one", "summary": "S1", "novelty": 1, "relevance": 1, "topics": ["a"], "why": "meh"},
            {"id": ids["Surprising headline two"], "title": "Translated two", "summary": "S2", "novelty": 5, "relevance": 5, "topics": ["b"], "why": "wow"},
        ])
    monkeypatch.setattr(curate, "llm_complete", fake_llm)
    out = curate.select(cands, INTERESTS, use_llm=True, limit=1, now=NOW)
    (card,) = [c for c in out["cards"] if c["type"] == "news"]
    assert card["title"] == "Translated two" and card["reason"] == "wow" and card["scores"]["new_world"] == 5
    assert out["llm"] is True


def test_llm_failure_keeps_heuristic_ranking(monkeypatch, db):
    con, path = db
    add(con, "a", "Some headline here", section="news")
    con.commit()
    cands = curate.prepare(path, INTERESTS, now=NOW)

    def boom(system, user):
        raise OSError("network down")
    monkeypatch.setattr(curate, "llm_complete", boom)
    out = curate.select(cands, INTERESTS, use_llm=True, now=NOW)
    assert len([c for c in out["cards"] if c["type"] == "news"]) == 1


def test_llm_disabled_without_key(monkeypatch):
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    assert curate.llm_enabled() is False
    monkeypatch.setenv("LLM_API_KEY", "k")
    assert curate.llm_enabled() is True


def test_llm_unknown_provider(monkeypatch):
    monkeypatch.setenv("LLM_API_KEY", "k")
    monkeypatch.setenv("LLM_PROVIDER", "nope")
    with pytest.raises(SystemExit):
        curate.llm_complete("s", "u")


# ---------------------------------------------------------------- upload
def test_upload_dry_run_sends_nothing(tmp_path, capsys, monkeypatch):
    card = {"id": "it-1", "type": "news", "title": "T", "summary": "S", "rubric": "R", "importance": 3, "platform": "P",
            "kind": "news", "for": "all", "urgency": "normal", "source": "src", "url": "https://x", "created_at": "2026",
            "reason": "r", "scores": {"new_world": 3}}
    path = tmp_path / "cards.json"
    path.write_text(json.dumps({"cards": [card]}))
    monkeypatch.setattr(curate, "api_call", lambda *a, **k: pytest.fail("network call in dry run"))
    curate.upload(path, tmp_path / "x.db", dry_run=True)
    assert "dry run" in capsys.readouterr().out


def test_upload_refuses_incomplete_cards(tmp_path):
    path = tmp_path / "cards.json"
    path.write_text(json.dumps({"cards": [{"id": "it-1", "type": "news"}]}))
    with pytest.raises(SystemExit):
        curate.upload(path, tmp_path / "x.db", dry_run=True)


def test_upload_posts_and_marks_items(db, tmp_path, monkeypatch):
    con, path = db
    add(con, "a", "Headline to be used", section="news")
    con.commit()
    out = curate.select(curate.prepare(path, INTERESTS, now=NOW), INTERESTS, use_llm=False, now=NOW)
    cards_path = tmp_path / "cards.json"
    cards_path.write_text(json.dumps(out))
    sent = []
    monkeypatch.setattr(curate, "api_call", lambda method, p, body=None: sent.append((method, p, body)) or {"ok": True})
    curate.upload(cards_path, path)
    assert [s[1] for s in sent] == ["cards", "items/mark"]
    assert sent[0][2]["replace_demo_types"] == ["news"]
    status = con.execute("SELECT status, card_id FROM items").fetchone()
    assert status[0] == "used" and status[1].startswith("it-")


def test_api_call_requires_env(monkeypatch):
    monkeypatch.delenv("API_BASE", raising=False)
    monkeypatch.delenv("API_TOKEN", raising=False)
    with pytest.raises(SystemExit):
        curate.api_call("GET", "items")


def test_interests_example_loads_and_is_complete():
    yaml = pytest.importorskip("yaml")
    cfg = yaml.safe_load((curate.ROOT / "config" / "interests.example.yaml").read_text(encoding="utf-8"))
    for key in ("topics", "stopwords", "regions", "source_weights", "freshness_half_life_hours"):
        assert key in cfg
    assert all({"id", "weight", "keywords"} <= set(t) for t in cfg["topics"])
