"""Parser tests on saved fixtures: RSS/Atom, HN Algolia, GitHub trending, Telegram, Hugging Face."""
import json

import collect


# ---------------------------------------------------------------- rss
def test_rss_items(serve, fixture_text):
    serve(fixture_text("rss_sample.xml"))
    items = collect.p_rss({"url": "https://example.com/feed.xml"})
    assert len(items) == 3

    first = items[0]
    assert first["title"] == "Acme Notes: an AI notebook for teams"
    assert first["url"] == "https://example.com/posts/acme-notes?utm_source=rss"
    assert first["author"] == "Jane Doe"
    assert first["published_at"] == "2026-01-05T10:30:00+00:00"
    assert first["image"] == "https://cdn.example.com/acme.png"  # media:thumbnail wins over inline <img>
    assert "Long form" in first["summary"]  # content:encoded preferred over description
    assert "Discussion" not in first["summary"]


def test_rss_podcast_falls_back_to_guid(serve, fixture_text):
    serve(fixture_text("rss_sample.xml"))
    items = collect.p_rss({"url": "https://example.com/feed.xml"})
    assert items[1]["url"] == "https://example.com/podcast/42"
    assert items[1]["image"] is None  # audio enclosure is not an image
    assert items[1]["published_at"] == "2026-01-06T08:00:00+00:00"


def test_rss_item_without_link_is_dropped_by_upsert(serve, fixture_text):
    serve(fixture_text("rss_sample.xml"))
    items = collect.p_rss({"url": "https://example.com/feed.xml"})
    assert items[2]["url"] == ""
    con = collect.db_connect(":memory:")
    src = {"id": "t", "section": "temka", "region": "world", "lang": "en"}
    assert collect.upsert(con, src, items[2]) is False
    assert con.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 0


def test_rss_max_items(serve, fixture_text):
    serve(fixture_text("rss_sample.xml"))
    assert len(collect.p_rss({"url": "u", "max_items": 1})) == 1


def test_atom_prefers_alternate_link(serve, fixture_text):
    serve(fixture_text("atom_sample.xml"))
    (item,) = collect.p_rss({"url": "https://blog.example.org/atom.xml"})
    assert item["url"] == "https://blog.example.org/small-models"
    assert item["title"] == "Notes on small models"
    assert item["author"] == "Sam Writer"
    assert item["published_at"] == "2026-01-04T12:00:00+00:00"
    assert "small models" in item["summary"]


def test_rss_broken_xml_regex_fallback(serve, fixture_text):
    serve(fixture_text("rss_broken.xml"))
    items = collect.p_rss({"url": "https://example.net/feed"})
    assert [i["url"] for i in items] == ["https://example.net/broken-1", "https://example.net/broken-2"]
    assert "unescaped ampersand" in items[0]["title"]
    assert items[0]["published_at"] == "2026-01-07T09:00:00+00:00"
    assert items[1]["published_at"] is None


# ---------------------------------------------------------------- algolia show hn
def test_algolia_showhn(serve, fixture_text):
    serve(fixture_text("algolia_showhn.json"))
    items = collect.p_algolia_showhn({"url": "https://hn.algolia.com/api/v1/search_by_date?tags=show_hn"})
    assert len(items) == 2

    a, b = items
    assert a["title"] == "Tiny CLI that summarises your git history"  # "Show HN:" prefix stripped
    assert a["url"] == "https://example.dev/gitsum"
    assert a["author"] == "alice"
    assert a["metric"] == "HN: 128 pts, 37 comments"
    assert a["published_at"] == "2026-01-05T09:15:00+00:00"
    assert a["raw"]["hn"] == "https://news.ycombinator.com/item?id=40000001"

    # no URL: falls back to the HN discussion page and keeps the text body
    assert b["url"] == "https://news.ycombinator.com/item?id=40000002"
    assert b["summary"].startswith("I built this")


# ---------------------------------------------------------------- github trending
def test_github_trending(serve, fixture_text):
    serve(fixture_text("github_trending.html"))
    items = collect.p_github_trending({"url": "https://github.com/trending?since=daily"})
    assert [i["title"] for i in items] == ["acme/rocket", "someone/notes"]  # malformed row skipped

    rocket, notes = items
    assert rocket["url"] == "https://github.com/acme/rocket"
    assert rocket["summary"] == "A fast & tiny framework for launching things"
    assert rocket["metric"] == "GitHub: 12 345\u2605, +1 500 today"
    assert rocket["raw"] == {"repo": "acme/rocket", "language": "Python", "stars": 12345, "gained": 1500, "period": "today"}

    assert notes["summary"] == ""
    assert notes["metric"] == "GitHub: 987\u2605, +42 this week"
    assert notes["raw"]["language"] is None
    assert notes["raw"]["gained"] == 42


# ---------------------------------------------------------------- telegram
def test_telegram_posts(serve, fixture_text):
    serve(fixture_text("telegram_channel.html"))
    items = collect.p_telegram({"url": "https://t.me/s/examplechannel"})
    assert [i["url"] for i in items] == ["https://t.me/examplechannel/101", "https://t.me/examplechannel/103"]  # 102 too short

    post = items[0]
    assert post["title"] == "Big announcement: we launched the new public API today."
    assert post["summary"].splitlines()[1] == "It supports webhooks & batch exports for everyone."
    assert post["image"] == "https://cdn.example.org/photo101.jpg"
    assert post["metric"] == "12.3K views"
    assert post["published_at"] == "2026-01-05T10:00:00+00:00"


def test_telegram_long_first_line_is_truncated(serve, fixture_text):
    serve(fixture_text("telegram_channel.html"))
    long_post = collect.p_telegram({"url": "https://t.me/s/examplechannel"})[1]
    assert len(long_post["title"]) == 141 and long_post["title"].endswith("\u2026")
    assert long_post["metric"] is None
    assert long_post["image"] is None


# ---------------------------------------------------------------- hugging face
def test_hf_models_and_spaces(serve, fixture_text):
    serve(fixture_text("hf_models.json"))
    models = collect.p_hf({"url": "https://huggingface.co/api/models?sort=trendingScore"})
    assert [m["url"] for m in models] == ["https://huggingface.co/acme/tiny-llm-7b", "https://huggingface.co/someone/old-style-id"]
    assert models[0]["metric"] == "HF: 321 \u2665"
    assert models[0]["summary"] == "text-generation, transformers, en"

    spaces = collect.p_hf({"url": "https://huggingface.co/api/spaces?sort=trendingScore"})
    assert spaces[0]["url"] == "https://huggingface.co/spaces/acme/tiny-llm-7b"


def test_every_configured_kind_has_a_parser():
    sources = collect.load_sources(collect.HERE / "sources.json")
    assert {s["kind"] for s in sources} <= set(collect.PARSERS)


def test_fixtures_are_valid_json():
    for name in ("algolia_showhn.json", "hf_models.json"):
        json.loads((collect.ROOT / "tests" / "collector" / "fixtures" / name).read_text(encoding="utf-8"))
