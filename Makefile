.PHONY: dev prod stop logs typecheck build

dev:
	docker compose up -d --build dev

prod:
	docker compose --profile prod up -d --build prod

stop:
	docker compose --profile prod down

logs:
	docker compose logs -f --tail=60 dev

typecheck:
	docker compose run --rm --no-deps dev bun run typecheck

build:
	docker compose run --rm --no-deps dev bun run build
