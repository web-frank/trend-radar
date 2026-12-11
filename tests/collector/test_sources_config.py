"""Static checks of the shipped source lists and a hygiene scan for leaked personal details."""
import json
import re
from pathlib import Path

import collect

ROOT = Path(__file__).resolve().parents[2]
REGIONS = {"world", "ru", "eu", "us", "asia", "africa", "latam", "mena"}
SECTIONS = {"temka", "news", "trend", "repo"}
WHERE = {"any", "local", "off"}

PERSONAL_TELEGRAM = ("tg_sebrant", "tg_kotenkov", "tg_denissexy", "tg_ilyakhov", "tg_krasinsky", "tg_lebedev", "tg_gavrikov",
                     "tg_koksharov", "tg_shakin", "tg_ryazanov", "tg_shumovsky", "tg_altunin")


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def test_default_sources_equal_example():
    assert load(ROOT / "collector" / "sources.json") == load(ROOT / "config" / "sources.example.json")


def test_source_entries_are_well_formed():
    for path in (ROOT / "config" / "sources.example.json", ROOT / "config" / "sources.optional-telegram.example.json"):
        sources = load(path)
        ids = [s["id"] for s in sources]
        assert len(ids) == len(set(ids)), f"duplicate ids in {path.name}"
        for s in sources:
            assert {"id", "name", "section", "kind", "url", "region", "lang", "where"} <= set(s), s["id"]
            assert s["section"] in SECTIONS, s["id"]
            assert s["region"] in REGIONS, s["id"]
            assert s["where"] in WHERE, s["id"]
            assert s["kind"] in collect.PARSERS, s["id"]
            assert s["url"].startswith("https://") or s["url"].startswith("http://"), s["id"]
            assert s.get("render") in (None, True), s["id"]


def test_no_personal_telegram_channels_in_default_list():
    ids = {s["id"] for s in load(ROOT / "collector" / "sources.json")}
    assert not ids & set(PERSONAL_TELEGRAM)
    assert not [s for s in load(ROOT / "collector" / "sources.json") if s["kind"] == "telegram"]


def test_optional_telegram_examples_are_telegram_only():
    sources = load(ROOT / "config" / "sources.optional-telegram.example.json")
    assert sources and all(s["kind"] == "telegram" and "t.me/s/" in s["url"] for s in sources)


def test_render_sources_are_marked():
    sources = load(ROOT / "config" / "sources.example.json")
    assert {s["id"] for s in sources if s.get("render")} >= {"yc_launches", "peerlist"}
    assert all(s["where"] in ("local", "off") or not s.get("render") for s in sources if s.get("render"))


def test_no_personal_strings_in_shipped_files():
    pattern = re.compile(r"frankweb|/home/sites|~/\.radar|/Users/|КОНТОРА", re.I)
    offenders = []
    for folder in ("collector", "config", "scripts"):
        for path in (ROOT / folder).rglob("*"):
            if path.is_file() and path.suffix in {".py", ".json", ".yaml", ".yml", ".sh", ".md"}:
                for n, line in enumerate(path.read_text(encoding="utf-8", errors="ignore").splitlines(), 1):
                    if pattern.search(line):
                        offenders.append(f"{path.relative_to(ROOT)}:{n}")
    assert not offenders, offenders
