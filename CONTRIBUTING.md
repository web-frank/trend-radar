# Contributing

## Add a source

1. Copy `config/sources.example.json` → `collector/sources.json` (if you have not already).
2. Append an object:

```json
{
  "id": "my_source",
  "name": "My Source",
  "section": "temka",
  "kind": "rss",
  "url": "https://example.com/feed.xml",
  "region": "world",
  "lang": "en"
}
```

3. Set `where` to `local` if the site blocks typical VPS IPs; set `render: true` if the page needs headless Chrome; set `where: off` if it only works in a real browser session.
4. If `kind` is new, add a parser in `collector/collect.py` and a fixture test under `tests/collector/`.
5. Document the source in `docs/sources.md`.

## Run tests

```bash
python -m pytest tests/ -q
php -l public/api.php
docker compose config
```

## Pull requests

Keep changes focused. Do not commit `.env`, databases, swipe history, or personal source lists.
