#!/usr/bin/env python3
"""Optional: images for Trend Radar cards. Download, shrink to WebP and store locally.

Requires Pillow (``pip install pillow``). Not needed if you are happy hot-linking source images.

For every card the first method that works wins:
  1. source - the image already in the card (``image`` field: RSS, Product Hunt, BetaList ...)
  2. og     - ``og:image`` / ``twitter:image`` from the card page (``url``)
  3. shot   - screenshot of the site via headless Chrome (``temka`` cards only; needs Chrome, see CHROME_PATH)
  4. logo   - site favicon (Google s2, 128 px), shown centred on a gradient
  5. nothing found - the app shows a coloured placeholder with a letter

For ``trend`` cards an author avatar is also fetched: X/Twitter photo (via unavatar.io, needs ``avatar_x`` in
sources.json), Telegram channel photo, or the blog favicon.

Usage::

    python3 fetch_images.py CARDS.json [IMG_DIR] [--avatars] [--source-only]

``IMG_DIR`` defaults to ``<cards file dir>/img``. In each card the fields ``image``, ``image_fit``, ``image_src``
and ``avatar`` are updated; the cards file is rewritten in place.

Environment: CHROME_PATH (optional, for screenshots), RADAR_SOURCES (sources.json location),
RADAR_IMG_SOURCE_ONLY=1 (same as --source-only).
"""
import argparse
import html
import io
import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None

HERE = Path(__file__).resolve().parent
try:
    from collect import find_chrome
except ImportError:  # pragma: no cover
    def find_chrome():
        return os.environ.get("CHROME_PATH") or None

# og images that merely repeat the headline as text are skipped
TEXT_CARD_PATTERNS = ("habr.com/share/", "/share/publication/", "og-image-generator", "/og?title=")

UA = os.environ.get("RADAR_USER_AGENT") or (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128 Safari/537.36")
try:
    import certifi
    CTX = ssl.create_default_context(cafile=certifi.where())
except Exception:  # noqa: BLE001
    CTX = ssl.create_default_context()


def fetch(url, binary=False, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9,ru;q=0.6"})
    with urllib.request.urlopen(req, timeout=timeout, context=CTX) as r:
        data = r.read()
    return data if binary else data.decode("utf-8", "ignore")


def og_image(page_url):
    page = fetch(page_url)
    for pat in (
        r'<meta[^>]+(?:property|name)=["\'](?:og:image(?::secure_url)?|twitter:image(?::src)?)["\'][^>]*content=["\']([^"\']+)',
        r'<meta[^>]+content=["\']([^"\']+)["\'][^>]*(?:property|name)=["\'](?:og:image|twitter:image)',
    ):
        m = re.search(pat, page, re.I)
        if m:
            return urllib.parse.urljoin(page_url, html.unescape(m.group(1)))
    return None


def to_webp(raw, out, width, square=False, min_side=120):
    if Image is None:
        raise RuntimeError("Pillow is not installed (pip install pillow)")
    img = Image.open(io.BytesIO(raw))
    img.load()
    if img.width < min_side or img.height < min_side:
        raise ValueError(f"too small ({img.width}x{img.height})")
    img = img.convert("RGBA" if img.mode in ("RGBA", "LA", "P") else "RGB")
    if square:
        s = min(img.size)
        img = img.crop(((img.width - s) // 2, (img.height - s) // 2, (img.width + s) // 2, (img.height + s) // 2))
        img = img.resize((width, width), Image.LANCZOS)
    elif img.width > width:
        img = img.resize((width, round(img.height * width / img.width)), Image.LANCZOS)
    out.parent.mkdir(parents=True, exist_ok=True)
    img.save(out, "WEBP", quality=78, method=6)


def screenshot(url, chrome):
    with tempfile.TemporaryDirectory() as d:
        shot = Path(d) / "s.png"
        subprocess.run([chrome, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", f"--user-data-dir={d}",
                        "--window-size=1200,750", f"--screenshot={shot}", url],
                       capture_output=True, timeout=45, check=False)
        return shot.read_bytes() if shot.exists() and shot.stat().st_size > 5000 else None


def logo(url):
    host = urllib.parse.urlparse(url).hostname
    return fetch(f"https://www.google.com/s2/favicons?domain={host}&sz=128", binary=True)


def product_url(c):
    """Product site: an explicit ``site`` field wins, otherwise the card url."""
    return c.get("site") or c.get("url")


def process(card, img_dir, rel, source_only=False):
    cid = card["id"]
    out = img_dir / f"{cid}.webp"
    url = product_url(card)
    tried = []

    def ok(kind, fit="cover"):
        card["image"] = f"{rel}/{cid}.webp"
        card["image_fit"] = fit
        card["image_src"] = kind
        return kind

    # 1. image from the source
    src = card.get("image")
    if src and src.startswith("http"):
        try:
            to_webp(fetch(src, binary=True), out, 900)
            return ok("source")
        except Exception as e:  # noqa: BLE001
            tried.append(f"source: {e}")
    # source images only: no og, screenshot or logo
    if source_only:
        card.pop("image", None)
        return "- no photo (source images only)"
    # 2. og:image
    if url:
        try:
            og = og_image(url)
            if og and any(p in og for p in TEXT_CARD_PATTERNS):
                tried.append("og: headline-as-image, skipped")
                og = None
            if og:
                to_webp(fetch(og, binary=True), out, 900)
                return ok("og")
            tried.append("og: no tag")
        except Exception as e:  # noqa: BLE001
            tried.append(f"og: {e}")
    # 3. site screenshot (startups only)
    chrome = find_chrome()
    if url and card.get("type") == "temka" and chrome and Path(chrome).exists():
        try:
            raw = screenshot(url, chrome)
            if raw:
                to_webp(raw, out, 900)
                return ok("shot")
        except Exception as e:  # noqa: BLE001
            tried.append(f"shot: {e}")
    # 4. logo
    if url:
        try:
            to_webp(logo(url), out, 128, min_side=32)
            return ok("logo", fit="contain")
        except Exception as e:  # noqa: BLE001
            tried.append(f"logo: {e}")
    card.pop("image", None)
    return "- " + "; ".join(tried)


def load_x_handles():
    """{person: X handle} from sources.json (``avatar_x`` field)."""
    path = Path(os.environ.get("RADAR_SOURCES") or HERE / "sources.json")
    try:
        sources = json.loads(path.read_text(encoding="utf-8"))
    except OSError:
        return {}
    return {s.get("person"): s["avatar_x"] for s in sources if s.get("avatar_x")}


def avatar(card, img_dir, rel, x_by_person):
    """Author avatar for ``trend`` cards: X photo (unavatar.io) -> Telegram channel photo -> blog favicon."""
    url = card.get("url") or ""
    out = img_dir / f"{card['id']}-avatar.webp"
    handle = x_by_person.get(card.get("person"))
    if handle:
        try:
            raw = fetch(f"https://unavatar.io/x/{handle}?fallback=false", binary=True)
            if len(raw) < 3000:  # grey X placeholder for "no photo"
                raise ValueError("placeholder without a photo")
            to_webp(raw, out, 160, square=True, min_side=100)
            card["avatar"] = f"{rel}/{card['id']}-avatar.webp"
            return "x"
        except Exception:  # noqa: BLE001
            pass
    try:
        if "t.me/" in url:
            channel = url.split("t.me/")[1].split("/")[0]
            page = fetch(f"https://t.me/s/{channel}")
            m = re.search(r'<meta property="og:image" content="([^"]+)"', page)
            raw = fetch(m.group(1), binary=True)
            to_webp(raw, out, 160, square=True, min_side=48)
        else:
            to_webp(logo(url), out, 128, square=True, min_side=32)
        card["avatar"] = f"{rel}/{card['id']}-avatar.webp"
        return "ok"
    except Exception as e:  # noqa: BLE001
        card.pop("avatar", None)
        return f"- {e}"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Download card images (optional, needs Pillow)")
    ap.add_argument("cards", help="cards JSON file (rewritten in place)")
    ap.add_argument("img_dir", nargs="?", help="output directory (default: <cards dir>/img)")
    ap.add_argument("--avatars", action="store_true", help="refresh avatars of trend cards even if present")
    ap.add_argument("--source-only", action="store_true", help="use only images provided by the source")
    a = ap.parse_args(argv)
    if Image is None:
        sys.exit("Pillow is required for fetch_images.py: pip install pillow")
    source_only = a.source_only or bool(os.environ.get("RADAR_IMG_SOURCE_ONLY"))
    cards_path = Path(a.cards).resolve()
    img_dir = Path(a.img_dir).resolve() if a.img_dir else cards_path.parent / "img"
    rel = "data/img"
    x_by_person = load_x_handles()
    data = json.loads(cards_path.read_text(encoding="utf-8"))
    for c in data["cards"]:
        if (c.get("image") or "").startswith(rel) and (img_dir / Path(c["image"]).name).exists():
            if c["type"] == "trend" and a.avatars:
                print(f"{c['id']:<30} image exists | avatar: {avatar(c, img_dir, rel, x_by_person)}")
            else:
                print(f"{c['id']:<30} already there")
            continue
        res = process(c, img_dir, rel, source_only) if c.get("url") or c.get("image") else "- no link"
        extra = f" | avatar: {avatar(c, img_dir, rel, x_by_person)}" if c["type"] == "trend" and (a.avatars or not c.get("avatar")) else ""
        # for Telegram posts og:image is the channel avatar: for trends it is only an avatar, for news a centred logo
        if "t.me/" in (c.get("url") or "") and c.get("image_src") == "og":
            if c["type"] == "trend":
                c.pop("image", None)
                c.pop("image_fit", None)
            else:
                c["image_fit"] = "logo"
        print(f"{c['id']:<30} {res}{extra}")
    cards_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
