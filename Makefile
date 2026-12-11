.PHONY: up down logs build pin token dev lint

up:            ## build and start everything (http://localhost:$(APP_PORT), default 8080)
	@test -f .env || cp .env.example .env
	docker compose up -d --build

down:          ## stop containers (volumes are kept)
	docker compose down

logs:
	docker compose logs -f --tail=100

build:
	docker compose build

pin:           ## set / change the PIN from the terminal
	docker compose exec php php scripts/setup_auth.php

token:         ## print the API token for agents
	docker compose exec php php scripts/setup_auth.php --show-token

dev:           ## no Docker: PHP built-in server on http://127.0.0.1:8080
	@test -f .env || cp .env.example .env
	php -S 127.0.0.1:8080 scripts/dev-router.php

lint:
	@for f in php/*.php public/*.php scripts/*.php; do php -l $$f >/dev/null || exit 1; done; echo ok
