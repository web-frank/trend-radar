# Trend Radar

[![CI](https://github.com/web-frank/trend-radar/actions/workflows/ci.yml/badge.svg)](https://github.com/web-frank/trend-radar/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Self-hosted PWA: публичные ленты стартапов, новостей и GitHub превращаются в дневную колоду карточек со свайпами.

![Скриншот-заготовка](docs/screenshot.png)

## Быстрый старт

```bash
cp .env.example .env
cp config/sources.example.json collector/sources.json
cp config/interests.example.yaml config/interests.yaml
docker compose up -d
```

Откройте `http://localhost:8080`, задайте PIN при первом входе. Пока сборщик не наполнил базу, показываются демо-карточки.

## Чем отличается

- Свой сервер, без трекинга
- $0/мес (SQLite + cron)
- 80+ открытых источников
- Свайпы как в Tinder, обучение на весах тем

## Настройка

- `collector/sources.json` — источники
- `config/interests.yaml` — темы и ключевые слова
- Опционально LLM через `LLM_API_KEY`

## Чего не умеет

Не соцсеть, не ходит в ваши личные логины «из коробки», без бухгалтерии и CRM.

## Безопасность

- Данные карточек и история свайпов хранятся только на вашем сервере (SQLite в `DATA_DIR`).
- Не коммитьте `.env` и `auth/` (хеш PIN, cookie/API-токены, passkeys, `LLM_API_KEY`, `GITHUB_TOKEN`).
- Для публичного доступа размещайте приложение за HTTPS-прокси и задайте `APP_ORIGIN`, `RP_ID` и `TRUSTED_PROXY`.
- Задайте `SETUP_CODE` в `.env`, чтобы защитить страницу первичной настройки PIN на публичном сервере.

## Лицензия

MIT © 2026 Daniel Raskopin — см. [LICENSE](LICENSE).

---

Made by Frankweb
