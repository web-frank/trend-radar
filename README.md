# Trend Radar

[![CI](https://github.com/web-frank/trend-radar/actions/workflows/ci.yml/badge.svg)](https://github.com/web-frank/trend-radar/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Self-hosted PWA that turns public startup/news/GitHub feeds into a daily swipe deck — like Tinder, for trends.

![Trend Radar swipe deck (demo data)](docs/screenshot.png)

## Quick start

```bash
cp .env.example .env
cp config/sources.example.json collector/sources.json
cp config/interests.example.yaml config/interests.yaml
docker compose up -d
```

Open `http://localhost:8080`, set a PIN on first launch, swipe. Demo cards load automatically until the collector fills your database.

Without Docker:

```bash
cp .env.example .env
# data/ and auth/ are created automatically; the first-run PIN is set on the login page
make dev        # PHP built-in server + scripts/dev-router.php (mirrors the nginx routing)
# in another terminal:
python collector/collect.py --only showhn,producthunt,github_trending_daily
```

## Why this

- **Self-hosted** — your swipes stay on your server
- **$0/month** — SQLite + cron, no SaaS
- **80+ open sources** — HN, Product Hunt, GitHub Trending, Reddit RSS, and more
- **Tinder-style swipes** — right / left / up / down
- **Learns from you** — topic weights; 3 left swipes mute a topic
- **No tracking** — no analytics SDKs

## Configure sources & interests

- `collector/sources.json` — what to crawl (`config/sources.example.json` is the template)
- `config/interests.yaml` — topics, keywords, stopwords, region labels
- Optional LLM enrichment: set `LLM_API_KEY` (+ `LLM_PROVIDER`, `LLM_MODEL`) for translate/summary; without a key, ranking is rule-based

See [docs/sources.md](docs/sources.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Backend notes

- **Layout in Docker:** nginx serves `app/` (only after sign-in, via `auth_request`), routes `/api/*` to `public/api.php?route=*`, and runs `public/login.php`, `logout.php`, `webauthn.php` through php-fpm. A `collector` sidecar runs `collector/collect.py` by cron (`deploy/cron/crontab`). The SQLite DB and auth files live in the `radar_data` / `radar_auth` volumes.
- **Auth:** the first visit to `/login.php` asks you to choose a 6-digit PIN (`SETUP_CODE` in `.env` additionally protects that page). From a terminal: `make pin`. Passkeys (Face ID / Touch ID) can be added after signing in. Agents use `Authorization: Bearer <token>`; print it with `make token`.
- **HTTPS:** the stack speaks plain HTTP on `APP_PORT`; put a TLS proxy (Caddy, Traefik, a cloud LB) in front, set `APP_ORIGIN=https://your.host`, `RP_ID=your.host`, and `TRUSTED_PROXY` to the proxy's address. Passkeys need HTTPS (or `localhost`).
- **Card types** accepted by `POST /api/cards`: `temka`, `news`, `trend`, `repo`, plus reflection types `insight`, `sales`, `self`, `fear`, `quote`, `great`.
- **Statuses** are English: `studying | in_progress | done | rejected`. Legacy Russian values (`изучаю`, `в работе`, `сделал`, `отказался`) are still accepted on write and converted.
- **Never deleted:** undoing a swipe sets `swipes.undone_at`; replacing demo cards sets `cards.hidden_at`.
- `goals` and `reflection` (weekly summaries) are stored in SQLite; `POST /api/goals` saves user goals, `POST /api/cards` accepts `reflection[]` and `goals[]`.

## What it does not do

- Not a social network or shared feed
- Does not scrape behind your personal logins out of the box
- Does not include accounting, CRM, or other personal dashboards

## Security

- Card data and swipe history are stored only on your server (SQLite in `DATA_DIR`).
- Never commit `.env` or `auth/` (PIN hash, cookie/API tokens, passkeys, `LLM_API_KEY`, `GITHUB_TOKEN`).
- For public deployments, place the app behind an HTTPS reverse proxy and set `APP_ORIGIN`, `RP_ID`, and `TRUSTED_PROXY`.
- Set `SETUP_CODE` in `.env` to protect the first-run PIN setup page on public servers.

## License

MIT © 2026 Daniel Raskopin — see [LICENSE](LICENSE).

---

Made by Frankweb
