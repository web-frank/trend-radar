"""Shared test setup: make ``collector/`` importable and provide a fixture loader. No network is used."""
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "collector"))

FIXTURES = Path(__file__).resolve().parent / "fixtures"


@pytest.fixture
def fixture_text():
    def load(name):
        return (FIXTURES / name).read_text(encoding="utf-8")
    return load


@pytest.fixture
def serve(monkeypatch):
    """Make ``collect.fetch`` return a fixture instead of hitting the network."""
    import collect

    def install(text):
        calls = []

        def fake_fetch(url, headers=None, timeout=25):
            calls.append(url)
            return text
        monkeypatch.setattr(collect, "fetch", fake_fetch)
        return calls
    return install
