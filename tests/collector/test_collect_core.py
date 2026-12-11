"""Core collector behaviour: URL/title normalisation, de-duplication, env configuration, run loop. No network."""
import json
import sqlite3
import urllib.error

import pytest

import collect

SRC = {"id": "feed_a", "section": "temka", "region": "world", "lang": "en"}


# ---------------------------------------------------------------- helpers
def test_norm_url_drops_tracking_and_noise():
    assert collect.norm_url("https://WWW.Example.com/a/b/?utm_source=x&id=7&fbclid=1#frag") == "https://example.com/a/b?id=7"
    assert collect.norm_url("http://example.com") == "http://example.com/"


def test_title_key_is_case_and_punctuation_insensitive():
    assert collect.title_key("Hello, World! It's NEW") == collect.title_key("hello world it s new")
    assert len(collect.title_key("w " * 30).split()) == 12


def test_clean_strips_html_and_cdata():
    assert collect.clean("<![CDATA[<p>Hi <b>there</b></p><script>x()</script>]]>") == "Hi there"
    assert collect.clean("a" * 50, limit=10) == "a" * 10


def test_parse_date_formats():
    assert collect.parse_date("Mon, 05 Jan 2026 10:30:00 +0300") == "2026-01-05T07:30:00+00:00"
    assert collect.parse_date("2026-01-05T10:30:00Z") == "2026-01-05T10:30:00+00:00"
    assert collect.parse_date("garbage") is None
    assert collect.parse_date(None) is None


# ---------------------------------------------------------------- upsert / merge
def test_upsert_new_then_seen_again():
    con = collect.db_connect(":memory:")
    item = {"title": "Acme launches something", "url": "https://example.com/p?utm_source=a"}
    assert collect.upsert(con, SRC, item) is True
    assert collect.upsert(con, {**SRC, "id": "feed_b"}, {**item, "url": "https://www.example.com/p/"}) is False
    row = con.execute("SELECT seen_count, sources FROM items").fetchone()
    assert row[0] == 2 and json.loads(row[1]) == ["feed_a", "feed_b"]


def test_upsert_merges_same_story_by_title():
    con = collect.db_connect(":memory:")
    title = "A rather long and descriptive headline about a startup launch"
    assert collect.upsert(con, SRC, {"title": title, "url": "https://one.example/x"}) is True
    assert collect.upsert(con, {**SRC, "id": "feed_b"}, {"title": title, "url": "https://two.example/y"}) is False
    assert con.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 1


def test_merge_other_database(tmp_path):
    other = tmp_path / "other.db"
    o = collect.db_connect(other)
    collect.upsert(o, {**SRC, "id": "local_feed"}, {"title": "Only seen at home", "url": "https://home.example/1"})
    o.commit()
    o.close()
    main = collect.db_connect(":memory:")
    collect.merge(main, str(other))
    assert main.execute("SELECT source_id FROM items").fetchone()[0] == "local_feed"


# ---------------------------------------------------------------- configuration from the environment
def test_default_db_is_data_radar_db_in_project():
    assert collect.DEFAULT_DB.endswith("data/radar.db")
    assert collect.DEFAULT_DB.startswith(str(collect.ROOT))


def test_radar_db_env_is_used(monkeypatch, tmp_path):
    monkeypatch.setenv("RADAR_DB", str(tmp_path / "x.db"))
    assert collect.build_parser().parse_args([]).db == str(tmp_path / "x.db")


def test_db_connect_creates_parent_dir(tmp_path):
    path = tmp_path / "nested" / "dir" / "radar.db"
    collect.db_connect(path).close()
    assert path.exists()


def test_github_token_raw_value(monkeypatch):
    monkeypatch.delenv("RADAR_GH_TOKEN", raising=False)
    monkeypatch.setenv("GITHUB_TOKEN", "ghp_abcdefghijklmnopqrstuvwxyz0123456789")
    assert collect.gh_token() == "ghp_abcdefghijklmnopqrstuvwxyz0123456789"


def test_github_token_from_file(monkeypatch, tmp_path):
    f = tmp_path / "token"
    f.write_text("  secret-from-file\n")
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.setenv("RADAR_GH_TOKEN", str(f))
    assert collect.gh_token() == "secret-from-file"


def test_github_token_precedence_and_empty(monkeypatch):
    monkeypatch.setenv("GITHUB_TOKEN", "ghp_first")
    monkeypatch.setenv("RADAR_GH_TOKEN", "ghp_second")
    assert collect.gh_token() == "ghp_first"
    monkeypatch.delenv("GITHUB_TOKEN")
    monkeypatch.delenv("RADAR_GH_TOKEN")
    assert collect.gh_token() == ""


def test_github_token_very_long_raw_value_is_not_a_path():
    assert collect.resolve_token("x" * 5000) == "x" * 5000


def test_chrome_path_env_wins(monkeypatch):
    monkeypatch.setenv("CHROME_PATH", "/opt/custom/chrome")
    assert collect.find_chrome() == "/opt/custom/chrome"


def test_chrome_not_found_returns_none(monkeypatch):
    monkeypatch.delenv("CHROME_PATH", raising=False)
    monkeypatch.setattr(collect.shutil, "which", lambda name: None)
    monkeypatch.setattr(collect, "CHROME_FALLBACKS", ())
    assert collect.find_chrome() is None


def test_render_source_without_chrome_fails_clearly(monkeypatch):
    monkeypatch.setattr(collect, "find_chrome", lambda: None)
    with pytest.raises(RuntimeError, match="CHROME_PATH"):
        collect.page({"url": "https://example.com", "render": True})


def test_force_ipv4_is_opt_in(monkeypatch):
    import socket
    seen = {}
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port, family=0, *a, **k: seen.setdefault("family", family))
    collect.force_ipv4()
    socket.getaddrinfo("example.com", 80)
    assert seen["family"] == socket.AF_INET


# ---------------------------------------------------------------- run loop
def _args(db, **kw):
    args = collect.build_parser().parse_args(["--db", str(db), "--sources", str(kw.pop("sources"))])
    for k, v in kw.items():
        setattr(args, k, v)
    return args


def test_run_respects_where_and_only(monkeypatch, tmp_path):
    sources = [
        {"id": "a", "section": "temka", "kind": "fake", "url": "u", "region": "world", "lang": "en", "where": "any"},
        {"id": "b", "section": "temka", "kind": "fake", "url": "u", "region": "world", "lang": "en", "where": "local"},
        {"id": "c", "section": "temka", "kind": "fake", "url": "u", "region": "world", "lang": "en", "where": "off"},
    ]
    sfile = tmp_path / "sources.json"
    sfile.write_text(json.dumps(sources))
    called = []

    def fake(src):
        called.append(src["id"])
        return [{"title": f"Title for {src['id']}", "url": f"https://example.com/{src['id']}"}]
    monkeypatch.setitem(collect.PARSERS, "fake", fake)
    monkeypatch.setattr(collect.time, "sleep", lambda s: None)

    db = tmp_path / "r.db"
    collect.run(_args(db, sources=sfile))
    assert called == ["a"]
    called.clear()
    collect.run(_args(db, sources=sfile, where="local"))
    assert called == ["b"]
    called.clear()
    collect.run(_args(db, sources=sfile, only="c"))  # --only ignores the where filter
    assert called == ["c"]

    runs = sqlite3.connect(db).execute("SELECT source_id, status, new_items FROM collector_runs ORDER BY id").fetchall()
    assert runs == [("a", "ok", 1), ("b", "ok", 1), ("c", "ok", 1)]


def test_run_records_errors_and_continues(monkeypatch, tmp_path):
    sources = [{"id": "bad", "section": "temka", "kind": "boom", "url": "u", "region": "world", "lang": "en"},
               {"id": "good", "section": "temka", "kind": "fine", "url": "u", "region": "world", "lang": "en"}]
    sfile = tmp_path / "sources.json"
    sfile.write_text(json.dumps(sources))

    def boom(src):
        raise urllib.error.HTTPError("u", 403, "Forbidden", {}, None)  # HTTP errors are not retried
    monkeypatch.setitem(collect.PARSERS, "boom", boom)
    monkeypatch.setitem(collect.PARSERS, "fine", lambda src: [{"title": "Fine item here", "url": "https://example.com/f"}])
    monkeypatch.setattr(collect.time, "sleep", lambda s: None)

    db = tmp_path / "r.db"
    collect.run(_args(db, sources=sfile))
    rows = dict((r[0], r[1]) for r in sqlite3.connect(db).execute("SELECT source_id, status FROM collector_runs"))
    assert rows == {"bad": "error", "good": "ok"}
